/**
 * DocMatica v3.4 — Clean Litematica-Style Schematic Overlay, In-Canvas Reflow & Reflective Pacing
 *
 * Designed from first principles for calm, effortless human revision on Google Docs:
 *  - Zero-regex anchor-split stream-DP alignment (< 2-5ms) + Canvas-rendered static marks layer
 *  - True in-canvas reflow expansion on hover & typing with multiply blitting (zero glyph clipping)
 *  - Character-level surgical diffs (green added letters + red deleted letters) & pure additive prefixes
 *  - Revision-first Reflective Pacing with slower cadence and clockwise-filling countdown circle
 *  - Session Activity Logger (`Logs` toggle + `Copy`) for agent debugging
 *  - Hidden/off by default on doc load — open anytime via Google Docs Tools → Diagram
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
  const VERSION = '3.6.8';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STORAGE_KEY_BP = `docmatica_bp_${DOC_ID}`;
  const STORAGE_KEY_PACE = `docmatica_pace_${DOC_ID}`;
  const STORAGE_KEY_SEMANTIC = `docmatica_semantic_${DOC_ID}`;
  const STORAGE_KEY_IGNORED = `docmatica_ignored_${DOC_ID}`;

  // Dual-layer per-doc persistence: mirrors to docs.google.com window.localStorage AND chrome.storage.local
  // so blueprints, ignored edits, Pace & Flex settings survive extension uninstall / reinstall!
  const Storage = {
    async get(key) {
      let extVal;
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          extVal = await new Promise(r => chrome.storage.local.get([key], res => r(res ? res[key] : undefined)));
        }
      } catch (_) {}
      if (extVal !== undefined && extVal !== null && extVal !== '') {
        // Mirror back into localStorage so future reinstalls always have the latest copy
        try { localStorage.setItem(key, JSON.stringify(extVal)); } catch (_) {}
        return extVal;
      }
      try {
        const raw = localStorage.getItem(key);
        if (raw !== null) {
          const parsed = JSON.parse(raw);
          // Re-hydrate chrome.storage.local after an uninstall/reinstall so popup.js sees it too
          if (parsed !== undefined && parsed !== null) {
            try {
              if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
                chrome.storage.local.set({ [key]: parsed });
              }
            } catch (_) {}
            return parsed;
          }
        }
      } catch (_) {}
      return extVal;
    },
    async set(key, val) {
      try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          await new Promise(r => chrome.storage.local.set({ [key]: val }, r));
        }
      } catch (_) {}
    }
  };

  const state = {
    viewMode: 'live',       // 'live' | 'updated'
    lastActiveViewMode: 'live',
    isHidden: true,         // Default OFF on doc load — reopen via Tools -> Diagram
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
    ignoredSigs: new Set(), // user-ignored schematic edits (content-addressed, persists per doc)
    hoverTargets: [],       // passive hover hitboxes in active-layer coords
    lastGhost: null,        // { paraIdx, rawLen } for completion ✓ pulse
    lastMouse: { x: -9999, y: -9999 },
    isMouseDown: false,
    activeHoverKey: null,
    activeHoverKind: null,
    hoverAnchorBox: null,
    hoverPendingKey: null,
    hoverEnterTimer: null,
    hoverLeaveTimer: null,
    lastKeystrokeTs: 0,
    animKey: null,
    animProgress: 0,
    animTarget: 0,
    animStartTs: 0,
    animStartVal: 0,
    animDurationMs: 120,
    animRaf: null,
    activeLayout: null,
    animCanvasEl: null,
    animBindings: [],
    perf: {
      dpSamples: [],
      renderSamples: [],
      paintSamples: []
    },
    logs: {
      enabled: false,
      startTs: 0,
      entries: [],
      lastCaretSig: '',
      lastWordsArr: [],
      lastSpanCount: -1
    },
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
      activeBeat: null,
      prevMatchedTotal: -1,
      revisedSincePause: 0,
      lastActiveEditKey: ''
    }
  };

  function recordPerfSample(bucket, ms) {
    const arr = state.perf[bucket];
    if (!arr) return;
    arr.push(ms);
    if (arr.length > 60) arr.shift();
  }

  function avgMax(arr) {
    if (!arr || !arr.length) return { avg: 0, max: 0 };
    let sum = 0, mx = 0;
    for (let i = 0; i < arr.length; i++) {
      sum += arr[i];
      if (arr[i] > mx) mx = arr[i];
    }
    return { avg: sum / arr.length, max: mx };
  }

  function formatRelTs(ms) {
    const totalMs = Math.max(0, Math.round(ms));
    const min = Math.floor(totalMs / 60000);
    const sec = Math.floor((totalMs % 60000) / 1000);
    const rem = totalMs % 1000;
    return `+${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(rem).padStart(3, '0')}`;
  }

  function logEvent(kind, detail) {
    if (!state.logs.enabled) return;
    const now = Date.now();
    if (!state.logs.startTs) state.logs.startTs = now;
    state.logs.entries.push({
      rel: formatRelTs(now - state.logs.startTs),
      kind,
      detail: String(detail || '')
    });
    if (state.logs.entries.length > 1200) {
      state.logs.entries.splice(0, 200);
    }
    updateLogsButtonUi();
  }

  function buildAgentLogText() {
    const dp = avgMax(state.perf.dpSamples);
    const ren = avgMax(state.perf.renderSamples);
    const pnt = avgMax(state.perf.paintSamples);
    const header = [
      `# DocMatica Session Log (v${VERSION})`,
      `# doc=${DOC_ID} | mode=${state.viewMode} | flex=${state.semanticLenient ? 'ON' : 'OFF'} | pace=${state.pace.enabled ? 'ON' : 'OFF'} | pages=${state.pages.length} | events=${state.logs.entries.length}`,
      `# perf: dp=${dp.avg.toFixed(2)}ms(max ${dp.max.toFixed(1)}ms) render=${ren.avg.toFixed(2)}ms(max ${ren.max.toFixed(1)}ms) paint=${pnt.avg.toFixed(2)}ms(max ${pnt.max.toFixed(1)}ms)`
    ];
    const lines = state.logs.entries.map(e => `[${e.rel}] ${e.kind} | ${e.detail}`);
    return header.concat(lines).join('\n');
  }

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

    /* Seamless per-page Retina marks canvas (0 DOM nodes per edit!) & reflow compositor canvas */
    .dm-marks-canvas {
      position: fixed;
      pointer-events: none;
      z-index: 2;
    }
    .dm-expand-canvas {
      position: fixed;
      pointer-events: none;
      z-index: 1;
    }

    /* Toolbar mini filling ring inside Pace button */
    .dm-tb-ring {
      width: 13px;
      height: 13px;
      transform: rotate(-90deg);
      flex-shrink: 0;
      display: none;
    }
    .dm-tb-ring.show {
      display: inline-block;
    }
    .dm-tb-ring .dm-ring-track {
      fill: none;
      stroke: rgba(255, 255, 255, 0.25);
      stroke-width: 2.2;
    }
    .dm-tb-ring .dm-ring-arc {
      fill: none;
      stroke: #4ade80;
      stroke-width: 2.2;
      stroke-linecap: round;
    }
    .dm-pill-btn:not(.active) .dm-tb-ring .dm-ring-track {
      stroke: #e4e4df;
    }
    .dm-pill-btn:not(.active) .dm-tb-ring .dm-ring-arc {
      stroke: #18181b;
    }
    .dm-logs-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #c4c4be;
      display: inline-block;
      margin-right: 4px;
      vertical-align: middle;
    }
    .dm-pill-btn.active .dm-logs-dot {
      background: #ef4444;
      box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.28);
    }
    .dm-pill-btn.logs-copy-btn {
      border-color: var(--dm-rule);
      color: var(--dm-ink);
      background: var(--dm-paper-subtle);
      font-size: 11px;
      padding: 3px 7px;
    }
    .dm-pill-btn.logs-copy-btn:hover {
      border-color: #000000;
      background: #ffffff;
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
      font-family: "Times New Roman", Times, Georgia, serif;
      font-size: 16px;
      line-height: 2.0;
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
      margin-bottom: 22px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 14px;
    }
    .dm-u-banner strong { color: #000000; font-weight: 600; }
    .dm-u-para { position: relative; margin-bottom: 14px; }
    .dm-u-para.kind-body { text-indent: 48px; }
    .dm-u-para.kind-meta { text-align: center; }
    .dm-u-para.kind-source { font-size: 14px; line-height: 1.6; margin-bottom: 7px; padding-left: 24px; text-indent: -24px; }
    .dm-ex-del {
      background: rgba(220, 38, 38, 0.13);
      color: #b91c1c;
      text-decoration: line-through;
      text-decoration-color: rgba(220, 38, 38, 0.85);
      text-decoration-thickness: 1.5px;
      border-radius: 2px;
      padding: 0 1.5px;
    }
    .dm-ex-rep-old {
      background: rgba(234, 88, 12, 0.13);
      color: #9a3412;
      text-decoration: line-through;
      text-decoration-color: rgba(234, 88, 12, 0.85);
      text-decoration-thickness: 1.5px;
      border-radius: 2px;
      padding: 0 1.5px;
    }
    .dm-ex-rep-new {
      background: rgba(234, 88, 12, 0.14);
      color: #c2410c;
      border-bottom: 1.5px solid rgba(234, 88, 12, 0.65);
      border-radius: 2px;
      padding: 0 2px;
    }
    .dm-ex-ins {
      background: rgba(22, 163, 74, 0.13);
      color: #15803d;
      border-bottom: 1.5px solid rgba(22, 163, 74, 0.62);
      border-radius: 2px;
      padding: 0 1.5px;
    }
    .dm-ex-para-missing {
      background: rgba(22, 163, 74, 0.08);
      border-left: 2.5px solid #16a34a;
      color: #15803d;
      padding: 6px 10px;
      border-radius: 0 4px 4px 0;
    }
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
    .dm-ignore-btn {
      position: absolute;
      pointer-events: auto;
      z-index: 30;
      background: #ffffff;
      color: #111111;
      border: 1px solid #d6d6d2;
      border-radius: 4px;
      padding: 3px 8px;
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
      font-size: 11px;
      font-weight: 600;
      line-height: 1.25;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.09);
      cursor: pointer;
      white-space: nowrap;
      transition: background 110ms ease, color 110ms ease, border-color 110ms ease;
    }
    .dm-ignore-btn:hover {
      background: #111111;
      color: #ffffff;
      border-color: #111111;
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
    <div id="dm-bar" class="dm-hidden">
      <div class="dm-meter">
        <div class="dm-meter-track"><div class="dm-meter-fill" id="dm-fill" style="width:0%"></div></div>
        <span class="dm-pct" id="dm-pct">0%</span>
      </div>
      <div class="dm-div"></div>
      <button class="dm-pill-btn pace-btn active" id="dm-pace-btn" title="Reflective pacing ON — Revision cadence (Alt+P)">
        <span class="dm-cadence-dot idle" id="dm-cadence-dot"></span>
        <svg class="dm-tb-ring" id="dm-tb-ring" viewBox="0 0 16 16" aria-hidden="true">
          <circle class="dm-ring-track" cx="8" cy="8" r="5.5"></circle>
          <circle class="dm-ring-arc" id="dm-tb-ring-arc" cx="8" cy="8" r="5.5" stroke-dasharray="34.558" stroke-dashoffset="34.558"></circle>
        </svg>
        <span id="dm-pace-lbl">Pace</span>
      </button>
      <button class="dm-pill-btn active" id="dm-flex-btn" title="Semantic leniency ON — allow synonyms like beneficial ≈ better (Alt+L)">Flex</button>
      <button class="dm-pill-btn" id="dm-logs-btn" title="Record doc activity &amp; perf logs to share with an agent">
        <span class="dm-logs-dot"></span><span>Logs</span>
      </button>
      <button class="dm-pill-btn logs-copy-btn" id="dm-logs-copy-btn" style="display:none" title="Copy recorded session logs to clipboard">Copy (0)</button>
      <button class="dm-pill-btn move-btn" id="dm-moves-btn" style="display:none">Moves</button>
      <button class="dm-pill-btn" id="dm-bp-btn">Blueprint</button>
      <div class="dm-div"></div>
      <button class="dm-hide-btn" id="dm-hide-btn" title="Hide toolbar &amp; overlay (reopen via Tools → Diagram)" aria-label="Hide">&times;</button>
    </div>
    <div id="dm-reread-pill" role="status" aria-live="polite">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle class="dm-ring-track" cx="8" cy="8" r="5.5"></circle>
        <circle class="dm-ring-arc" id="dm-reread-arc" cx="8" cy="8" r="5.5" stroke-dasharray="34.558" stroke-dashoffset="34.558"></circle>
      </svg>
      <span class="dm-reread-text" id="dm-reread-text">Reread paragraph · check flow</span>
      <span class="dm-reread-sec" id="dm-reread-sec">18s</span>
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
  const $paceBtn = shadow.getElementById('dm-pace-btn');
  const $paceLbl = shadow.getElementById('dm-pace-lbl');
  const $tbRing = shadow.getElementById('dm-tb-ring');
  const $tbRingArc = shadow.getElementById('dm-tb-ring-arc');
  const $flexBtn = shadow.getElementById('dm-flex-btn');
  const $logsBtn = shadow.getElementById('dm-logs-btn');
  const $logsCopyBtn = shadow.getElementById('dm-logs-copy-btn');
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

  function updateLogsButtonUi() {
    if ($logsBtn) $logsBtn.classList.toggle('active', state.logs.enabled);
    if ($logsCopyBtn) {
      const cnt = state.logs.entries.length;
      const show = state.logs.enabled || cnt > 0;
      $logsCopyBtn.style.display = show ? 'inline-block' : 'none';
      $logsCopyBtn.textContent = `Copy (${cnt})`;
    }
  }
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
    .replace(/(\.dm-(?:marks-canvas|expand-canvas|done-pop|focus-ring|pace-ring)\s*\{[^}]*?)position:\s*fixed;/g, '$1position: absolute;');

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

  function getSelectionRects() {
    const out = [];
    // 1. Legacy DOM selection overlays (if present)
    const overlays = document.querySelectorAll('.kix-selection-overlay');
    for (const el of overlays) {
      const r = el.getBoundingClientRect();
      if (r.width > 2 && r.height > 2) out.push(r);
    }
    // 2. Canvas-rendered blue selection rectangles captured by canvas-hook.js (modern Google Docs!)
    if (out.length === 0 && state.pages && state.pages.length > 0) {
      const canvasByUid = new Map();
      document.querySelectorAll('canvas.kix-canvas-tile-content').forEach(c => {
        if (c.dataset && c.dataset.docmaticaUid) canvasByUid.set(c.dataset.docmaticaUid, c);
      });
      for (const p of state.pages) {
        if (!p || !p.selectionRects || !p.selectionRects.length) continue;
        const c = canvasByUid.get(p.uid);
        if (!c) continue;
        const cr = c.getBoundingClientRect();
        if (!cr || cr.width < 10 || cr.height < 10) continue;
        for (const sr of p.selectionRects) {
          if (sr.w > 2 && sr.h > 2) {
            out.push({
              left: cr.left + sr.x,
              top: cr.top + sr.y,
              right: cr.left + sr.x + sr.w,
              bottom: cr.top + sr.y + sr.h,
              width: sr.w,
              height: sr.h
            });
          }
        }
      }
    }
    return out;
  }

  function hasActiveTextSelection() {
    return getSelectionRects().length > 0;
  }

  function makeIgnoreSig(sp, words) {
    if (!sp) return '';
    const del = sp.deleteText
      ? sp.deleteText.trim()
      : (sp.wordStart >= 0 && words[sp.wordStart] ? words[sp.wordStart].text : '');
    const ins = (sp.insertWords || []).slice(0, 6).join(' ');
    const prevIdx = sp.wordStart >= 0 ? sp.wordStart - 1 : sp.slot - 1;
    const nextIdx = sp.wordEnd >= 0 ? sp.wordEnd + 1 : sp.slot;
    const prevW = prevIdx >= 0 && words[prevIdx] ? words[prevIdx].strict : '';
    const nextW = nextIdx >= 0 && nextIdx < words.length && words[nextIdx] ? words[nextIdx].strict : '';
    return `${sp.type}|${del}|${ins}|${prevW}|${nextW}`;
  }

  function isSpanIgnored(sp, words) {
    if (!state.ignoredSigs || state.ignoredSigs.size === 0) return false;
    return state.ignoredSigs.has(makeIgnoreSig(sp, words));
  }

  function rectsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2) {
    return ax1 < bx2 && ax2 > bx1 && ay1 < by2 && ay2 > by1;
  }

  function findSpansInSelection(activeSpans, words, selRects) {
    if (!activeSpans.length || !selRects.length) return [];
    const hits = [];
    for (const sp of activeSpans) {
      let matched = false;
      if (sp.wordStart >= 0) {
        const end = Math.min(words.length - 1, sp.wordEnd >= 0 ? sp.wordEnd : sp.wordStart);
        for (let wi = sp.wordStart; wi <= end && !matched; wi++) {
          const w = words[wi];
          if (!w || !w.fl || !w.fl.rect) continue;
          const x1 = w.fl.rect.left + w.x;
          const y1 = w.fl.rect.top + w.y;
          const x2 = x1 + w.w;
          const y2 = y1 + w.h;
          for (const sr of selRects) {
            if (rectsIntersect(x1, y1, x2, y2, sr.left, sr.top, sr.right, sr.bottom)) {
              matched = true;
              break;
            }
          }
        }
      } else if (sp.type === 'insert') {
        const aw = (sp.slot > 0 && words[sp.slot - 1]) || words[sp.slot] || null;
        if (aw && aw.fl && aw.fl.rect) {
          const anchorX = sp.slot > 0 && words[sp.slot - 1] ? (aw.fl.rect.left + aw.x + aw.w) : (aw.fl.rect.left + aw.x);
          const y1 = aw.fl.rect.top + aw.y;
          const y2 = y1 + aw.h;
          for (const sr of selRects) {
            if (rectsIntersect(anchorX - 8, y1, anchorX + 8, y2, sr.left, sr.top, sr.right, sr.bottom)) {
              matched = true;
              break;
            }
          }
        }
      }
      if (matched) hits.push(sp);
    }
    return hits;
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
      base = 11000;
      jitter = 4000; // ~11-15s thoughtful revision breath between sentences
    } else if (boundaryKind === 'slowdown') {
      base = 8000;
      jitter = 3000; // ~8-11s slow-down breath when rushing through revisions
    } else if (boundaryKind === 'revision') {
      base = 7000;
      jitter = 2500; // ~7-9.5s calm revision beat between edits
    } else if (boundaryKind === 'clause') {
      base = 7500;
      jitter = 3000; // ~7.5-10.5s at commas/clauses
    } else {
      base = 6500;
      jitter = 2500; // ~6.5-9.0s between phrases
    }
    if (cadenceState === 'fast') base += 2000;
    return Math.round(base + Math.random() * jitter);
  }

  function computeRereadDurationMs(wordCount) {
    const scaled = 15000 + Math.min(5000, Math.max(0, (wordCount || 40) * 40));
    return Math.round(scaled + Math.random() * 2500); // ~15-22.5s thoughtful reread checkpoint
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
    updateToolbarPaceRing(0, 0, false);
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
    updateToolbarPaceRing(0, 0, false);
    stopPaceAnimationLoopIfIdle();
  }

  function updateToolbarPaceRing(elapsedFrac, remSec, active) {
    if (!$tbRing || !$tbRingArc || !$cadenceDot || !$paceLbl) return;
    if (active) {
      $cadenceDot.style.display = 'none';
      $tbRing.classList.add('show');
      // Clockwise FILL IN: 0% -> 100% (dashoffset goes from CIRCUMFERENCE -> 0)
      const clamped = Math.max(0, Math.min(1, elapsedFrac));
      $tbRingArc.setAttribute('stroke-dashoffset', (PACE_RING_CIRCUMFERENCE * (1 - clamped)).toFixed(2));
      $paceLbl.textContent = `Pace · ${Math.max(1, remSec)}s`;
    } else {
      $tbRing.classList.remove('show');
      $cadenceDot.style.display = '';
      $paceLbl.textContent = 'Pace';
    }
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
      updateToolbarPaceRing(0, 0, false);
      return;
    }

    let keepRunning = false;
    let tbShown = false;

    // 1. Update floating paragraph reread checkpoint pill (fills clockwise 0% -> 100%)
    if (p.rereadUntilTs > now && p.rereadDurationMs > 0) {
      keepRunning = true;
      const remMs = Math.max(0, p.rereadUntilTs - now);
      const elapsedFrac = Math.max(0, Math.min(1, 1 - remMs / p.rereadDurationMs));
      const remSec = Math.max(1, Math.ceil(remMs / 1000));
      if ($rereadArc) {
        $rereadArc.setAttribute('stroke-dashoffset', (PACE_RING_CIRCUMFERENCE * (1 - elapsedFrac)).toFixed(2));
      }
      if ($rereadSec) {
        $rereadSec.textContent = `${remSec}s`;
      }
      if ($rereadPill && !$rereadPill.classList.contains('show')) {
        $rereadPill.classList.add('show');
      }
      updateToolbarPaceRing(elapsedFrac, remSec, true);
      tbShown = true;
    } else if ($rereadPill && $rereadPill.classList.contains('show')) {
      $rereadPill.classList.remove('show');
    }

    // 2. Update active inline thinking/revision countdown ring beside caret (fills clockwise 0% -> 100%)
    const activeUntil = p.activeBeat ? p.activeBeat.untilTs : p.pauseUntilTs;
    const activeDur = p.activeBeat ? p.activeBeat.durationMs : p.pauseDurationMs;
    if (activeUntil > now && activeDur > 0) {
      keepRunning = true;
      const remMs = Math.max(0, activeUntil - now);
      const elapsedFrac = Math.max(0, Math.min(1, 1 - remMs / activeDur));
      const remSec = Math.max(1, Math.ceil(remMs / 1000));
      if (p.activeRingProgress && p.activeRingProgress.isConnected) {
        p.activeRingProgress.setAttribute('stroke-dashoffset', (PACE_RING_CIRCUMFERENCE * (1 - elapsedFrac)).toFixed(2));
      }
      if (p.activeRingSec && p.activeRingSec.isConnected) {
        p.activeRingSec.textContent = `${remSec}s`;
      }
      if (!tbShown) {
        updateToolbarPaceRing(elapsedFrac, remSec, true);
        tbShown = true;
      }
    }

    if (!tbShown) {
      updateToolbarPaceRing(0, 0, false);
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
    p.pauseKind = boundaryKind === 'sentence' ? 'sentence' : boundaryKind === 'slowdown' ? 'slowdown' : boundaryKind === 'revision' ? 'revision' : 'clause';
    p.pauseLabel = boundaryKind === 'slowdown' ? 'Slow down' : boundaryKind === 'sentence' ? 'Pause' : 'Breathe';
    p.pauseFromTokenIdx = fromTokenIdx;
    p.revisedSincePause = 0;
    logEvent('pace', `pause_start kind=${p.pauseKind} dur=${dur}ms fromTok=${fromTokenIdx}`);
    p.pauseTimer = setTimeout(() => {
      p.pauseTimer = null;
      p.pauseUntilTs = 0;
      p.pauseDurationMs = 0;
      p.pauseKind = '';
      p.pauseLabel = '';
      p.activeBeat = null;
      updateToolbarPaceRing(0, 0, false);
      updateCadenceIndicator();
      logEvent('pace', 'pause_done');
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
    logEvent('pace', `reread_start para=${p.rereadParaLabel} dur=${dur}ms`);
    if ($rereadText) {
      $rereadText.textContent = `Reread ${p.rereadParaLabel} · check flow`;
    }
    if ($rereadSec) {
      $rereadSec.textContent = `${Math.ceil(dur / 1000)}s`;
    }
    if ($rereadArc) {
      $rereadArc.setAttribute('stroke-dashoffset', PACE_RING_CIRCUMFERENCE.toFixed(2));
    }
    if ($rereadPill && !state.isHidden && state.viewMode === 'live') {
      $rereadPill.classList.add('show');
    }
    p.rereadTimer = setTimeout(() => {
      clearRereadBeat();
      updateCadenceIndicator();
      logEvent('pace', 'reread_done');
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
    logEvent('pace', 'pause_skip');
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
      if (burstMs >= 11000 || (burstMs >= 6500 && approxWpm >= 62)) {
        nextState = 'fast';
        title = 'Moving fast — slow down and review your revision (Alt+P to toggle)';
        // Actively nudge user to slow down during brisk revision bursts
        if ((burstMs >= 13000 || (burstMs >= 7500 && approxWpm >= 72)) && p.pauseUntilTs <= now && p.rereadUntilTs <= now) {
          p.burstStartTs = now;
          startClausePause('slowdown', -1);
          showToast('Slow down — take a breath on this revision', 2200);
        }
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

  function trackRevisionProgressForPace(stream) {
    const p = state.pace;
    if (!p.enabled || !stream || !stream.alignment) return;
    const now = Date.now();
    const matched = stream.alignment.stats ? stream.alignment.stats.matched : 0;
    if (p.prevMatchedTotal >= 0 && matched > p.prevMatchedTotal && p.lastTypingTs > 0 && now - p.lastTypingTs < 12000) {
      p.revisedSincePause += (matched - p.prevMatchedTotal);
      // Sensitive revision-first trigger: after revising >= 2 words in a burst and not already paused,
      // arm a calm revision thinking beat so hard revision work stays deliberate!
      if (p.revisedSincePause >= 2 && p.pauseUntilTs <= now && p.rereadUntilTs <= now) {
        startClausePause('revision', -1);
      }
    }
    p.prevMatchedTotal = matched;
  }

  function applyReflectivePacing(ghostPlan) {
    const p = state.pace;
    if (!p.enabled || !ghostPlan || (ghostPlan.mode !== 'inline' && ghostPlan.mode !== 'touching-replace') || !ghostPlan.expansionReq) {
      // If user just finished an active edit (transitioned to complete after typing), arm a revision beat!
      if (p.enabled && ghostPlan && ghostPlan.mode === 'complete' && p.lastActiveEditKey && p.lastTypingTs > 0 && Date.now() - p.lastTypingTs < 8000) {
        if (p.revisedSincePause >= 2 && p.pauseUntilTs <= Date.now() && p.rereadUntilTs <= Date.now()) {
          startClausePause('revision', -1);
        }
        p.lastActiveEditKey = '';
      }
      p.activeBeat = null;
      return null;
    }

    const now = Date.now();
    const paraIdx = ghostPlan.paraIdx;
    const editKey = ghostPlan.expansionReq.key || '';

    // 1. If a paragraph reread checkpoint is active and user moved to a different paragraph,
    //    hold back the next paragraph behind a filling inline reread ring!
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

    // 2. If a revision/clause pause is currently counting down and user moved to a DIFFERENT edit
    //    (or finished a clause), show the filling countdown ring instead of immediately revealing!
    if (p.pauseUntilTs > now) {
      const isSameUnfinishedEdit = editKey && editKey === p.lastActiveEditKey && ghostPlan.mode === 'inline' && p.pauseKind === 'revision';
      if (!isSameUnfinishedEdit) {
        const beat = {
          kind: p.pauseKind || 'revision',
          label: p.pauseLabel || 'Next',
          untilTs: p.pauseUntilTs,
          durationMs: p.pauseDurationMs,
          caretPos: ghostPlan.caretPos
        };
        p.activeBeat = beat;
        ensurePaceAnimationLoop();
        return beat;
      }
    }

    p.lastActiveEditKey = editKey;

    if (ghostPlan.mode !== 'inline') {
      p.activeBeat = null;
      return null;
    }

    const tokens = ghostPlan.ghostTokens;
    if (!tokens || !tokens.length) {
      p.activeBeat = null;
      return null;
    }

    const firstTok = tokens[0];
    const firstIdx = typeof firstTok === 'object' && typeof firstTok.idx === 'number' ? firstTok.idx : -1;
    if (firstIdx < 0) {
      p.activeBeat = null;
      return null;
    }

    // 3. Moved cursor to a new paragraph or jumped outside current clause window -> reveal fresh clause
    const movedElsewhere =
      p.horizonParaIdx !== paraIdx ||
      p.horizonEndTokenIdx < 0 ||
      firstIdx < p.horizonStartTokenIdx - 2 ||
      firstIdx > p.horizonEndTokenIdx + 4;

    if (movedElsewhere) {
      const { endPos, boundaryKind } = pickClauseHorizon(tokens);
      const endTok = tokens[Math.max(0, endPos)];
      p.horizonParaIdx = paraIdx;
      p.horizonStartTokenIdx = firstIdx;
      p.horizonEndTokenIdx = endTok.idx;
      p.horizonBoundaryKind = boundaryKind;
      // Show full ghost text (never truncate with '···') while Pace tracks clause/sentence rhythm
      ghostPlan.expansionReq.hasMoreAfterHorizon = false;
      p.activeBeat = null;
      return null;
    }

    // 4. User just finished typing the last word of the revealed clause and more tokens follow
    if (firstIdx > p.horizonEndTokenIdx) {
      const typedEnough = (p.horizonEndTokenIdx - p.horizonStartTokenIdx) >= 1 || p.horizonBoundaryKind === 'sentence';
      const typedRecently = p.lastTypingTs > 0 && (now - p.lastTypingTs) < 12000;
      const wasJustPausedHere = p.pauseFromTokenIdx === firstIdx;

      if (typedEnough && typedRecently && !wasJustPausedHere) {
        startClausePause(p.horizonBoundaryKind, firstIdx);
        const beat = {
          kind: p.pauseKind || 'clause',
          label: p.pauseLabel || 'Next',
          untilTs: p.pauseUntilTs,
          durationMs: p.pauseDurationMs,
          caretPos: ghostPlan.caretPos
        };
        p.activeBeat = beat;
        return beat;
      }

      p.pauseFromTokenIdx = -1;
      const { endPos, boundaryKind } = pickClauseHorizon(tokens);
      p.horizonStartTokenIdx = firstIdx;
      p.horizonEndTokenIdx = tokens[Math.max(0, endPos)].idx;
      p.horizonBoundaryKind = boundaryKind;
      ghostPlan.expansionReq.hasMoreAfterHorizon = false;
      p.activeBeat = null;
      return null;
    }

    // 5. Still typing inside the active clause — show full text with zero '···' truncation
    ghostPlan.expansionReq.hasMoreAfterHorizon = false;
    p.activeBeat = null;
    return null;
  }

  function createInlinePaceRingEl(paceBeat, localLeft, localTop) {
    const remMs = Math.max(0, paceBeat.untilTs - Date.now());
    const elapsedFrac = paceBeat.durationMs > 0 ? Math.max(0, Math.min(1, 1 - remMs / paceBeat.durationMs)) : 1;
    const secText = `${Math.max(1, Math.ceil(remMs / 1000))}s`;

    const el = document.createElement('div');
    el.className = `dm-pace-ring${paceBeat.kind === 'reread' ? ' is-reread' : ''}`;
    el.style.left = `${localLeft}px`;
    el.style.top = `${localTop}px`;
    el.title = 'Revision pace — circle fills until next reveal (click or press Alt+Space to unlock early)';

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
    arc.setAttribute('stroke-dashoffset', (PACE_RING_CIRCUMFERENCE * (1 - elapsedFrac)).toFixed(2));
    svg.appendChild(track);
    svg.appendChild(arc);

    const lbl = document.createElement('span');
    lbl.textContent = paceBeat.label || 'Next';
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
    const replaceExtraGap = exp.kind === 'replace' ? 3 : 0;
    const isAdditivePrefix = Boolean(exp.isAdditivePrefix);
    let curX = exp.insertStartX + ((exp.noLeadingSpace && !hasExplicitLeadingSpace) ? 0 : spaceW + replaceExtraGap);
    if (exp.source === 'cursor-replace' && typeof exp.caretLocalX === 'number' && Math.abs(exp.caretLocalX - exp.insertStartX) <= 6) {
      curX = Math.max(curX, exp.caretLocalX + 5);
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

    const firstTailSameLine = tailItems.length > 0 && tailItems[0].fl === insertLine ? tailItems[0] : null;
    const prevSameLineWord =
      !isMissingGap && exp.anchorWordIdx >= 0 && stream.words[exp.anchorWordIdx] && stream.words[exp.anchorWordIdx].fl === insertLine
        ? stream.words[exp.anchorWordIdx]
        : null;

    if (tailItems.length > 0 && !exp.noTrailingSpace) {
      const firstTailTxt = tailItems[0].text || '';
      if (!/^[,.;:!?)\]]/.test(firstTailTxt)) {
        curX += spaceW;
      }
    }

    const reflowedTail = [];
    const reflowedWordMap = new Map();
    let hasLineWrap = false;
    for (let ti = 0; ti < tailItems.length; ti++) {
      const tw = tailItems[ti];
      const twW = Math.max(1, tw.srcW);
      if (curX + twW > maxRightX + 2 && curX > bodyLeftX + 4) {
        curBaseY += linePitch;
        curX = bodyLeftX;
      }
      if (Math.abs(curBaseY - tw.srcBaseY) >= 1) hasLineWrap = true;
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
      isAdditivePrefix,
      hasLineWrap,
      firstTailSrcX: firstTailSameLine ? firstTailSameLine.srcX : null,
      prevWordRightX: prevSameLineWord ? (prevSameLineWord.x + prevSameLineWord.w) : null,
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
   * Uses `multiply` blitting onto opaque `#ffffff` paper so glyphs NEVER clip or slice adjacent letters!
   */
  function paintCanvasExpansion(canvasOut, layout, progress, toX, toY) {
    const paintT0 = performance.now();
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

    // Crop compositor canvas strictly to the dirty vertical band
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

    // 1. Compute exact editClearX so `firstTailSameLine` (e.g. "A" of "Alternatively,") is 100% erased
    //    and NEVER sliced in half, while NEVER erasing any letter of the preceding word!
    let editClearX = layout.kind === 'replace'
      ? Math.min(pageW, layout.eraseStartX + 2.5)
      : Math.max(0, layout.eraseStartX + 0.5);
    if (typeof layout.firstTailSrcX === 'number') {
      editClearX = Math.min(editClearX, layout.firstTailSrcX - 1.5);
    }
    if (typeof layout.prevWordRightX === 'number') {
      editClearX = Math.max(editClearX, layout.prevWordRightX + 0.5);
    }
    editClearX = Math.max(0, Math.min(pageW, editClearX));

    ctx.fillStyle = '#ffffff';
    if (layout.isMissingGap) {
      const clearTop = layout.editLineTop;
      const clearBot = Math.max(layout.paraOrigBottom + curDeltaY, layout.expandedContentBottom);
      if (clearBot > clearTop) {
        ctx.fillRect(0, clearTop, pageW, clearBot - clearTop);
      }
    } else {
      if (!layout.isTrailingEmptyLine) {
        ctx.fillRect(editClearX, layout.editLineTop, Math.max(0, pageW - editClearX), Math.max(0, layout.editLineBottom - layout.editLineTop));
      }
      const belowEditTop = layout.isTrailingEmptyLine ? layout.paraOrigBottom : layout.editLineBottom;
      const expandedParaBot = layout.paraOrigBottom + curDeltaY;
      if (expandedParaBot > belowEditTop) {
        // Erase full page width for lower lines of this paragraph so left-margin wrapped words never leave ghosts
        ctx.fillRect(0, belowEditTop, pageW, expandedParaBot - belowEditTop);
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

    // 3. Blit reflowed tail words using `multiply` onto `#ffffff` paper:
    //    white background pixels become 100% transparent -> ZERO glyph clipping!
    //    When lines wrap (`hasLineWrap`), render cleanly at destination positions with smooth fade-in
    //    so wrapped words NEVER collide mid-animation with same-line words!
    const padX = 1;
    const padTop = layout.ascent + 3;
    const padBot = layout.descent + 3;
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    for (const run of layout.blitRuns) {
      const sameLine = !layout.hasLineWrap && Math.abs(run.dstBaseY - run.srcBaseY) < 1;
      const dx = sameLine ? run.srcX + (run.dstX - run.srcX) * ease : run.dstX;
      const dBaseY = sameLine ? run.srcBaseY : run.dstBaseY;
      const alpha = sameLine ? 1 : Math.min(1, 0.25 + ease * 0.75);

      const sx = Math.max(0, run.srcX - padX);
      const sy = Math.max(0, run.srcBaseY - padTop);
      const sw = Math.min(pageW - sx, run.srcW + padX * 2);
      const sh = Math.min(pageH - sy, padTop + padBot);
      if (sw <= 0.5 || sh <= 0.5) continue;
      try {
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
      } catch (_) {}
    }
    ctx.restore();

    // 4. Draw expanded blueprint text natively in document font & baseline
    const isTypingGhost = layout.source === 'cursor' && !layout.isAdditivePrefix;
    const isReplaceExpand = !isTypingGhost && !layout.isAdditivePrefix && layout.kind === 'replace';
    ctx.save();
    ctx.globalAlpha = Math.min(1, ease * 1.15);
    ctx.font = layout.baseFont;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';

    layout.expandedSegs.forEach((seg, si) => {
      const px = seg.x - 2.5;
      const py = seg.baseY - layout.ascent - 1;
      const pw = seg.w + 5;
      const ph = layout.ascent + layout.descent + 2;

      drawRoundedRectPath(ctx, px, py, pw, ph, 3);
      ctx.fillStyle = isTypingGhost
        ? 'rgba(15, 23, 42, 0.04)'
        : isReplaceExpand
          ? 'rgba(234, 88, 12, 0.10)'
          : 'rgba(22, 163, 74, 0.10)';
      ctx.fill();

      if (!isTypingGhost) {
        ctx.fillStyle = isReplaceExpand ? 'rgba(234, 88, 12, 0.45)' : 'rgba(22, 163, 74, 0.48)';
        ctx.fillRect(px + 2, seg.baseY + Math.max(2, layout.descent * 0.45), Math.max(0, pw - 4), 1.35);
        ctx.fillStyle = isReplaceExpand ? 'rgba(194, 65, 12, 0.95)' : 'rgba(21, 128, 61, 0.96)';
        ctx.fillText(seg.text, seg.x, seg.baseY);
      } else if (si === 0 && layout.highlightFirstWord) {
        const m = /^(\s*\S+)([\s\S]*)$/.exec(seg.text);
        if (m) {
          const w1 = m[1];
          const rest = m[2];
          const w1Width = measureTextCached(layout.baseFont, w1);
          ctx.fillStyle = 'rgba(0, 0, 0, 0.66)';
          ctx.fillText(w1, seg.x, seg.baseY);
          ctx.save();
          ctx.strokeStyle = 'rgba(0, 0, 0, 0.36)';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          const uy = seg.baseY + Math.max(2, layout.descent * 0.45);
          ctx.moveTo(seg.x, uy);
          ctx.lineTo(seg.x + w1Width, uy);
          ctx.stroke();
          ctx.restore();
          if (rest) {
            ctx.fillStyle = 'rgba(0, 0, 0, 0.36)';
            ctx.fillText(rest, seg.x + w1Width, seg.baseY);
          }
        } else {
          ctx.fillStyle = 'rgba(0, 0, 0, 0.40)';
          ctx.fillText(seg.text, seg.x, seg.baseY);
        }
      } else {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.36)';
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

    // 5. Crisp 2px transparent caret corridor strictly bounded BEFORE `firstTailSrcX`
    //    so Google Docs' live blinking caret is ALWAYS visible while NEVER leaking the next word's left edge!
    if (
      typeof layout.caretLocalX === 'number' &&
      typeof layout.caretLocalTop === 'number'
    ) {
      const slitL = layout.caretLocalX - 0.5;
      const maxSlitR = typeof layout.firstTailSrcX === 'number'
        ? Math.min(layout.caretLocalX + 2.0, layout.firstTailSrcX - 0.5)
        : layout.caretLocalX + 2.0;
      const slitW = maxSlitR - slitL;
      if (slitW >= 1.0) {
        ctx.clearRect(slitL, layout.caretLocalTop - 1, slitW, (layout.caretLocalH || 19) + 2);
      } else {
        // Caret sits right on firstTailSrcX: draw a crisp native-style black caret directly over paper
        ctx.fillStyle = '#000000';
        ctx.fillRect(layout.caretLocalX, layout.caretLocalTop, 1.5, layout.caretLocalH || 18);
      }
    }
    recordPerfSample('paintSamples', performance.now() - paintT0);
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
      repaintActivePageMarks(state.animProgress, toX, toY);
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
    if (state.activeHoverKey) {
      logEvent('hover_leave', state.activeHoverKey);
    }
    state.activeHoverKey = null;
    state.activeHoverKind = null;
    if (state.activeLayout && state.activeLayout.source === 'hover' && state.animCanvasEl && state.animProgress > 0.01) {
      startExpansionAnim(0, 95, () => {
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
    if (state.isHidden || state.viewMode !== 'live' || state.isMouseDown || isBlueprintModalOpen() || hasActiveTextSelection()) return;
    // Cursor placement ALWAYS takes priority over mouse hover — never fight the active cursor expansion!
    if (state.activeLayout && (state.activeLayout.source === 'cursor' || state.activeLayout.source === 'cursor-replace')) {
      if (state.activeHoverKey) {
        state.activeHoverKey = null;
        state.activeHoverKind = null;
        state.hoverAnchorBox = null;
      }
      if (state.hoverEnterTimer) { clearTimeout(state.hoverEnterTimer); state.hoverEnterTimer = null; }
      if (state.hoverLeaveTimer) { clearTimeout(state.hoverLeaveTimer); state.hoverLeaveTimer = null; }
      return;
    }
    if (!state.hoverTargets.length && !state.activeLayout) return;

    const anchor = ensureScrollAnchor();
    const hostRect = anchor ? anchor.host.getBoundingClientRect() : { left: 0, top: 0 };
    const mx = state.lastMouse.x - hostRect.left;
    const my = state.lastMouse.y - hostRect.top;

    // Anti-jitter lock: if a hover expansion is already open and the mouse is STILL inside its
    // original anchor box OR over its expanded preview text, keep it locked!
    // (Prevents reflow-shifted neighboring hitboxes from stealing hover and causing open/close loops.)
    if (state.activeHoverKey) {
      let stillOnActive = false;
      if (state.hoverAnchorBox) {
        const b = state.hoverAnchorBox;
        if (mx >= b.left - 12 && mx <= b.right + 12 && my >= b.top - 12 && my <= b.bottom + 12) {
          stillOnActive = true;
        }
      }
      if (!stillOnActive && state.activeLayout && state.activeLayout.source === 'hover' && state.activeLayout.expandedSegs?.length) {
        const lay = state.activeLayout;
        const px = state.lastMouse.x - lay.pageRect.left;
        const py = state.lastMouse.y - lay.pageRect.top;
        stillOnActive = lay.expandedSegs.some(seg =>
          px >= seg.x - 14 &&
          px <= seg.x + seg.w + 12 &&
          py >= seg.baseY - lay.ascent - 10 &&
          py <= seg.baseY + lay.descent + 10
        );
      }
      if (stillOnActive) {
        if (state.hoverLeaveTimer) {
          clearTimeout(state.hoverLeaveTimer);
          state.hoverLeaveTimer = null;
        }
        if (state.hoverEnterTimer) {
          clearTimeout(state.hoverEnterTimer);
          state.hoverEnterTimer = null;
        }
        return;
      }
    }

    // Nearest-center forgiving hit detection so adjacent pips never flicker!
    let hit = null;
    let bestScore = Infinity;
    for (const ht of state.hoverTargets) {
      const pad = ht.key === state.activeHoverKey ? 10 : 4;
      const left = ht.anchored ? ht.left : ht.left - hostRect.left;
      const top = ht.anchored ? ht.top : ht.top - hostRect.top;
      const right = ht.anchored ? ht.right : ht.right - hostRect.left;
      const bottom = ht.anchored ? ht.bottom : ht.bottom - hostRect.top;
      if (mx >= left - pad && mx <= right + pad && my >= top - pad && my <= bottom + pad) {
        const cx = (left + right) * 0.5;
        const cy = (top + bottom) * 0.5;
        const dist = Math.hypot(mx - cx, my - cy);
        const score = dist + (ht.kind === 'delete' ? 18 : 0) - (ht.key === state.activeHoverKey ? 12 : 0);
        if (score < bestScore) {
          bestScore = score;
          hit = { ...ht, normLeft: left, normTop: top, normRight: right, normBottom: bottom };
        }
      }
    }

    if (hit) {
      if (state.hoverLeaveTimer) {
        clearTimeout(state.hoverLeaveTimer);
        state.hoverLeaveTimer = null;
      }
      if (hit.key === state.activeHoverKey) return;
      // Short 45ms stability debounce so sweeping the mouse across the page never jitters 5 expansions
      if (state.hoverPendingKey === hit.key && state.hoverEnterTimer) return;
      if (state.hoverEnterTimer) clearTimeout(state.hoverEnterTimer);
      state.hoverPendingKey = hit.key;
      const pendingHit = hit;
      state.hoverEnterTimer = setTimeout(() => {
        state.hoverEnterTimer = null;
        state.hoverPendingKey = null;
        if (state.isHidden || state.viewMode !== 'live' || state.isMouseDown) return;
        if (state.activeLayout && (state.activeLayout.source === 'cursor' || state.activeLayout.source === 'cursor-replace')) return;
        state.activeHoverKey = pendingHit.key;
        state.activeHoverKind = pendingHit.kind;
        state.hoverAnchorBox = {
          left: pendingHit.normLeft,
          top: pendingHit.normTop,
          right: pendingHit.normRight,
          bottom: pendingHit.normBottom
        };
        logEvent('hover_enter', `${pendingHit.key} kind=${pendingHit.kind} mouse=(${Math.round(state.lastMouse.x)},${Math.round(state.lastMouse.y)})`);
        renderLiveEdit();
      }, 45);
      return;
    }

    if (state.hoverEnterTimer) {
      clearTimeout(state.hoverEnterTimer);
      state.hoverEnterTimer = null;
      state.hoverPendingKey = null;
    }

    if (state.activeHoverKey) {
      if (!state.hoverLeaveTimer) {
        state.hoverLeaveTimer = setTimeout(() => {
          state.hoverLeaveTimer = null;
          state.hoverAnchorBox = null;
          collapseHoverExpansionSmoothly();
        }, 140);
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

  // Persistent per-page Retina marks canvas pool (ZERO 250-node DOM rebuilds!)
  const marksCanvasPool = new Map();
  let lastPageDrawItems = new Map(); // pageUid -> { pageRect, items }

  function getOrCreateMarksCanvas(uid) {
    let c = marksCanvasPool.get(uid);
    if (!c) {
      c = document.createElement('canvas');
      c.className = 'dm-marks-canvas';
      c.dataset.docmaticaInternal = '1';
      marksCanvasPool.set(uid, c);
    }
    return c;
  }

  function paintMarksOnPageCanvas(uid, pageRect, items, progress, activeLayout, toX, toY) {
    const c = getOrCreateMarksCanvas(uid);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const ease = easeOutCubic(progress);
    const extraH = activeLayout && activeLayout.pageUid === uid && activeLayout.deltaY > 0.5
      ? Math.min(260, Math.ceil(activeLayout.deltaY * ease) + 16)
      : 0;
    const w = Math.max(1, Math.round(pageRect.width));
    const h = Math.max(1, Math.round(pageRect.height + extraH));
    const tw = Math.round(w * dpr);
    const th = Math.round(h * dpr);
    if (c.width !== tw || c.height !== th) {
      c.width = tw;
      c.height = th;
    }
    c.style.left = `${toX(pageRect.left)}px`;
    c.style.top = `${toY(pageRect.top)}px`;
    c.style.width = `${w}px`;
    c.style.height = `${h}px`;

    const ctx = c.getContext('2d');
    if (!ctx) return c;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      let ox = 0;
      let oy = 0;
      let alpha = 1;
      if (it.shiftMode === 'shift') {
        ox = (it.dx || 0) * ease;
        oy = (it.dy || 0) * ease;
      } else if (it.shiftMode === 'fade-out') {
        alpha = Math.max(0, 1 - ease * 1.45);
        if (alpha <= 0.01) continue;
      } else if (it.shiftMode === 'fade-in') {
        alpha = Math.min(1, ease * 1.35);
        if (alpha <= 0.01) continue;
      }

      ctx.save();
      if (alpha < 0.999) ctx.globalAlpha = alpha;
      const x = it.x + ox;
      const y = it.y + oy;

      if (it.kind === 'del' || it.kind === 'rep') {
        const isRep = it.kind === 'rep';
        drawRoundedRectPath(ctx, x, y, it.w, it.h, 2.5);
        ctx.fillStyle = isRep
          ? (it.hovered ? 'rgba(234, 88, 12, 0.22)' : 'rgba(234, 88, 12, 0.13)')
          : (it.hovered ? 'rgba(220, 38, 38, 0.23)' : 'rgba(220, 38, 38, 0.13)');
        ctx.fill();

        // Crisp center strikethrough
        ctx.fillStyle = isRep ? 'rgba(234, 88, 12, 0.85)' : 'rgba(220, 38, 38, 0.85)';
        ctx.fillRect(x, y + it.h * 0.52, it.w, 1.75);

        if (isRep) {
          ctx.save();
          ctx.strokeStyle = it.hovered ? 'rgba(234, 88, 12, 0.92)' : 'rgba(234, 88, 12, 0.58)';
          ctx.lineWidth = 1.5;
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          ctx.moveTo(x + 1, y + it.h - 0.5);
          ctx.lineTo(x + it.w - 1, y + it.h - 0.5);
          ctx.stroke();
          ctx.restore();

          // Orange › pip at top-right (hidden when expanded)
          if (it.showPip && !it.expanded) {
            const px = x + it.w - 7;
            const py = y - 9;
            drawRoundedRectPath(ctx, px, py, 12, 12, 2.5);
            ctx.fillStyle = it.hovered ? '#c2410c' : '#ea580c';
            ctx.fill();
            ctx.fillStyle = '#ffffff';
            ctx.font = '700 10px -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('›', px + 6, py + 5.5);
          }
        }
      } else if (it.kind === 'char-del') {
        // Surgical red delete strictly over the single letter (e.g. "l" in "realtor's")
        drawRoundedRectPath(ctx, x, y, it.w, it.h, 2);
        ctx.fillStyle = it.hovered ? 'rgba(220, 38, 38, 0.28)' : 'rgba(220, 38, 38, 0.18)';
        ctx.fill();
        ctx.fillStyle = 'rgba(220, 38, 38, 0.92)';
        ctx.fillRect(x, y + it.h * 0.52, it.w, 1.85);
      } else if (it.kind === 'char-rep') {
        // Surgical orange letter replacement (e.g. "w" -> "W" in "was" -> "Was", "s" -> "c" in "fasts" -> "facts")
        drawRoundedRectPath(ctx, x, y, it.w, it.h, 2);
        ctx.fillStyle = it.hovered ? 'rgba(234, 88, 12, 0.26)' : 'rgba(234, 88, 12, 0.16)';
        ctx.fill();
        ctx.fillStyle = 'rgba(234, 88, 12, 0.90)';
        ctx.fillRect(x, y + it.h * 0.52, it.w, 1.75);
        ctx.save();
        ctx.strokeStyle = it.hovered ? 'rgba(234, 88, 12, 0.95)' : 'rgba(234, 88, 12, 0.68)';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([2, 1.5]);
        ctx.beginPath();
        ctx.moveTo(x + 0.5, y + it.h - 0.5);
        ctx.lineTo(x + it.w - 0.5, y + it.h - 0.5);
        ctx.stroke();
        ctx.restore();
        if (!it.expanded && it.repText) {
          const bFont = '700 9.5px -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';
          const tw = measureTextCached(bFont, it.repText);
          const pw = Math.max(12, Math.ceil(tw + 6));
          const ph = 12;
          const px = x + it.w * 0.5 - pw * 0.5;
          const py = y - 10;
          drawRoundedRectPath(ctx, px, py, pw, ph, 2.5);
          ctx.fillStyle = it.hovered ? '#c2410c' : '#ea580c';
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.font = bFont;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(it.repText, px + pw * 0.5, py + ph * 0.5 + 0.5);
        }
      } else if (it.kind === 'char-ins') {
        if (!it.expanded) {
          if (it.style === 'caret') {
            // Clean green stem at exact insertion point + compact superscript badge in inter-line whitespace
            // (zero overlap with adjacent words like "size [d] painting" or "the [c] realtor's")
            ctx.fillStyle = it.hovered ? '#15803d' : '#16a34a';
            ctx.fillRect(x - 0.75, y, 1.75, it.h);
            const bFont = '700 9.5px -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';
            const tw = measureTextCached(bFont, it.text);
            const pw = Math.max(12, Math.ceil(tw + 6));
            const ph = 12;
            const px = x - pw * 0.5;
            const py = y - 10;
            drawRoundedRectPath(ctx, px, py, pw, ph, 2.5);
            ctx.fill();
            ctx.fillStyle = '#ffffff';
            ctx.font = bFont;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(it.text, px + pw * 0.5, py + ph * 0.5 + 0.5);
          } else {
            // Tight inline punctuation / hyphen / end-of-line suffix aligned strictly to document baseline
            const bw = Math.max(4.5, it.w);
            drawRoundedRectPath(ctx, x, y, bw, it.h, 2);
            ctx.fillStyle = it.hovered ? 'rgba(22, 163, 74, 0.24)' : 'rgba(22, 163, 74, 0.14)';
            ctx.fill();
            ctx.fillStyle = 'rgba(22, 163, 74, 0.72)';
            ctx.fillRect(x + 0.5, y + it.h - 1.4, bw - 1, 1.4);
            ctx.fillStyle = it.hovered ? '#166534' : '#15803d';
            ctx.font = it.font;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            ctx.fillText(it.text, x + bw * 0.5, (it.baseY !== undefined ? it.baseY + oy : y + it.baseOffset));
          }
        }
      } else if (it.kind === 'tick') {
        if (!it.expanded) {
          ctx.fillStyle = it.hovered ? '#15803d' : '#16a34a';
          ctx.fillRect(x, y, 1.75, it.h);
          const bx = x - 5.25;
          const by = y - 10;
          const sz = it.hovered ? 13 : 12;
          const off = it.hovered ? -0.5 : 0;
          drawRoundedRectPath(ctx, bx + off, by + off, sz, sz, 2.5);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.font = '700 9.5px -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('+', bx + 6, by + 6);
        }
      }
      ctx.restore();
    }
    return c;
  }

  /**
   * True In-Canvas Full-Page Reflow for Expanded Mode:
   * Paints every visible paragraph directly onto the actual Google Docs page canvas in the
   * document's exact typography (Times New Roman / font size / line pitch / margins), with ALL
   * additions and replacements expanded inline — zero floating pills, zero overlap, zero jumping!
   */
  function paintExpandedCanvasPages(validPages, words, spans, bodyLeftX, toX, toY) {
    const outCanvases = [];
    if (!validPages.length || !words.length) return outCanvases;

    // Index active (non-ignored) spans by wordStart and insert slot
    const spanByWordStart = new Map();
    const insertsBySlot = new Map();
    for (const sp of spans) {
      if (sp.type === 'insert') {
        if (!insertsBySlot.has(sp.slot)) insertsBySlot.set(sp.slot, []);
        insertsBySlot.get(sp.slot).push(sp);
      } else if (sp.wordStart >= 0) {
        if (!spanByWordStart.has(sp.wordStart)) spanByWordStart.set(sp.wordStart, []);
        spanByWordStart.get(sp.wordStart).push(sp);
      }
    }

    const scopeInsWords = (sp) => {
      if (!sp.insertTokens || !sp.insertTokens.length) return sp.insertWords || [];
      const firstPara = typeof sp.insertTokens[0] === 'object' ? sp.insertTokens[0].paraIdx : -1;
      const out = [];
      for (let k = 0; k < sp.insertTokens.length; k++) {
        const tk = sp.insertTokens[k];
        if (k > 0 && typeof tk === 'object' && tk.isParaStart && tk.paraIdx !== firstPara) break;
        out.push(typeof tk === 'string' ? tk : tk.raw);
      }
      return out.length ? out : (sp.insertWords || []);
    };

    // Group word indices by pageUid
    const wordsByPage = new Map();
    for (let wi = 0; wi < words.length; wi++) {
      const uid = words[wi].fl.page.uid;
      if (!wordsByPage.has(uid)) wordsByPage.set(uid, []);
      wordsByPage.get(uid).push(wi);
    }

    // Carry overflow draw commands cleanly from Page N onto Page N+1 so no line is EVER sliced at page breaks!
    let carryCommands = [];

    for (const vp of validPages) {
      const uid = vp.page.uid;
      const pageRect = vp.rect;
      const wIndices = wordsByPage.get(uid);
      if ((!wIndices || !wIndices.length) && !carryCommands.length) continue;

      const pitch = vp.page.linePitch || 32;
      const leftMargin = Math.max(48, bodyLeftX || 96);
      const rightMargin = Math.max(leftMargin + 220, pageRect.width - leftMargin + 4);
      const pageTopMargin = Math.max(72, (wIndices && wIndices.length ? words[wIndices[0]].fl.line.baseY : 96));
      const pageBottomLimit = Math.max(pageTopMargin + 200, pageRect.height - 64);

      // Partition page's words into visual paragraphs
      const paras = [];
      let curPara = null;
      for (const wi of (wIndices || [])) {
        const w = words[wi];
        const fl = w.fl;
        const prevFl = curPara ? curPara.lastFl : null;
        const isNewLine = !prevFl || fl !== prevFl;
        const bigGap = prevFl && (fl.line.baseY - prevFl.line.baseY > pitch * 1.38);
        const indentedNewLine = isNewLine && prevFl && fl.line.x > leftMargin + 18 && prevFl.line.x <= leftMargin + 14;
        if (!curPara || bigGap || indentedNewLine) {
          curPara = {
            firstFl: fl,
            lastFl: fl,
            startBaseY: fl.line.baseY,
            firstLineX: fl.line.x,
            domFont: fl.line.font || '16px "Times New Roman", Times, serif',
            fontSize: fl.line.fontSize || 16,
            wordIndices: [wi]
          };
          paras.push(curPara);
        } else {
          curPara.lastFl = fl;
          curPara.wordIndices.push(wi);
        }
      }

      // Build flat inline reflow token stream per paragraph & lay out wrapped lines
      // IMPORTANT: Leave clean paragraphs (zero edits and unshifted) 100% native Google Docs canvas!
      const drawCommands = [];
      const maskBands = [];
      const expandedWordPos = new Map(); // wi -> { x, baseY, w, fz, font, text }
      const emittedInsertSlots = new Set();
      let maxBottomY = 0;
      let cursorBaseY = 0;

      // Place any lines carried over from the previous page at the top of this page
      if (carryCommands.length > 0) {
        const carryPitch = Math.max(22, Math.round(pitch * 0.78));
        const baseShift = pageTopMargin - carryCommands[0].baseY;
        const firstLineY = carryCommands[0].baseY;
        let lastCarryY = pageTopMargin;
        for (const cmd of carryCommands) {
          const lineStep = Math.round((cmd.baseY - firstLineY) / Math.max(1, cmd.pitchUsed || pitch));
          const ny = pageTopMargin + lineStep * carryPitch;
          drawCommands.push({ ...cmd, baseY: ny });
          if (ny > lastCarryY) lastCarryY = ny;
        }
        maskBands.push({ top: Math.max(0, Math.floor(pageTopMargin - 20)), bottom: Math.ceil(lastCarryY + 14) });
        cursorBaseY = lastCarryY;
        maxBottomY = Math.max(maxBottomY, lastCarryY + 12);
        carryCommands = [];
      }

      for (let pi = 0; pi < paras.length; pi++) {
        const para = paras[pi];
        const fz = para.fontSize || 16;
        const domFont = para.domFont;
        const spaceW = Math.max(3.5, measureTextCached(domFont, ' '));
        const pWords = para.wordIndices;

        // Check if this paragraph actually has any active edits or is pushed down by an earlier edited paragraph
        let paraHasEdits = false;
        if (!emittedInsertSlots.has(pWords[0]) && insertsBySlot.has(pWords[0])) {
          paraHasEdits = true;
        }
        for (let k = 0; k < pWords.length && !paraHasEdits; k++) {
          const wi = pWords[k];
          if (spanByWordStart.has(wi)) { paraHasEdits = true; break; }
          if (!emittedInsertSlots.has(wi + 1) && insertsBySlot.has(wi + 1)) { paraHasEdits = true; break; }
        }

        const pushedDown = (pi > 0 || cursorBaseY > 0) && cursorBaseY + Math.max(pitch * 1.08, fz * 1.75) > para.startBaseY + 2;
        if (!paraHasEdits && !pushedDown) {
          // Clean, unshifted paragraph: do NOT mask or redraw — leave native Google Docs canvas 100% untouched!
          cursorBaseY = para.lastFl.line.baseY;
          continue;
        }

        const paraStartY = (pi === 0 && cursorBaseY === 0)
          ? para.startBaseY
          : Math.max(para.startBaseY, cursorBaseY + Math.max(pitch * 1.08, fz * 1.75));
        const bandTopY = Math.min(paraStartY, para.firstFl.line.baseY) - fz * 1.15;

        // Flatten words + active spans into inline tokens
        const toks = [];
        const pushInsertsAt = (slot) => {
          if (emittedInsertSlots.has(slot)) return;
          const list = insertsBySlot.get(slot);
          if (!list) return;
          emittedInsertSlots.add(slot);
          for (const isp of list) {
            const ws = scopeInsWords(isp);
            for (const tw of ws) {
              toks.push({ kind: 'ins', text: tw, font: domFont, noSpace: false, wi: -1 });
            }
          }
        };

        pushInsertsAt(pWords[0]);
        let idxPos = 0;
        while (idxPos < pWords.length) {
          const wi = pWords[idxPos];
          const w = words[wi];
          const wFont = w.font || domFont;
          const wSpans = spanByWordStart.get(wi);
          if (wSpans && wSpans.length) {
            const sp = wSpans[0];
            if (sp.type === 'delete') {
              while (idxPos < pWords.length && pWords[idxPos] <= sp.wordEnd) {
                const dwIdx = pWords[idxPos];
                const dw = words[dwIdx];
                toks.push({ kind: 'del', text: dw.text, font: dw.font || domFont, noSpace: false, wi: dwIdx });
                idxPos++;
              }
              pushInsertsAt(pWords[idxPos - 1] + 1);
              continue;
            }
            if (sp.type === 'replace') {
              while (idxPos < pWords.length && pWords[idxPos] <= sp.wordEnd) {
                const rwIdx = pWords[idxPos];
                const rw = words[rwIdx];
                toks.push({ kind: 'rep-old', text: rw.text, font: rw.font || domFont, noSpace: false, wi: rwIdx });
                idxPos++;
              }
              const repNew = scopeInsWords(sp);
              for (const nw of repNew) {
                toks.push({ kind: 'rep-new', text: nw, font: domFont, noSpace: false, wi: -1 });
              }
              pushInsertsAt(pWords[idxPos - 1] + 1);
              continue;
            }
            if (sp.type === 'space') {
              const splitPts = sp.splitIndices || [];
              let prevCut = 0;
              for (let si = 0; si < splitPts.length; si++) {
                const cut = splitPts[si];
                const part = w.text.slice(prevCut, cut);
                if (part) toks.push({ kind: 'doc', text: part, font: wFont, noSpace: si > 0, wi: si === 0 ? wi : -1 });
                toks.push({ kind: 'ins', text: '␣', font: wFont, noSpace: true, wi: -1 });
                prevCut = cut;
              }
              const tailPart = w.text.slice(prevCut);
              if (tailPart) toks.push({ kind: 'doc', text: tailPart, font: wFont, noSpace: true, wi: -1 });
              idxPos++;
              pushInsertsAt(wi + 1);
              continue;
            }
            if (sp.type === 'chardiff') {
              toks.push({ kind: 'chardiff', text: w.text, charOps: sp.charOps || [], font: wFont, noSpace: false, wi });
              idxPos++;
              pushInsertsAt(wi + 1);
              continue;
            }
            if (sp.type === 'prefix') {
              const pfxWords = sp.insertWords || [];
              for (let k = 0; k < pfxWords.length; k++) {
                toks.push({ kind: 'ins', text: pfxWords[k], font: k === pfxWords.length - 1 ? wFont : domFont, noSpace: false, wi: -1 });
              }
              toks.push({ kind: 'doc', text: w.text, font: wFont, noSpace: true, wi });
              idxPos++;
              pushInsertsAt(wi + 1);
              continue;
            }
            if (sp.type === 'suffix') {
              toks.push({ kind: 'doc', text: w.text, font: wFont, noSpace: false, wi });
              const sfx0 = sp.insertWords[0] || '';
              if (sfx0) toks.push({ kind: 'ins', text: sfx0, font: wFont, noSpace: true, wi: -1 });
              for (let k = 1; k < sp.insertWords.length; k++) {
                toks.push({ kind: 'ins', text: sp.insertWords[k], font: domFont, noSpace: false, wi: -1 });
              }
              idxPos++;
              pushInsertsAt(wi + 1);
              continue;
            }
            if (sp.type === 'join' && idxPos + 1 < pWords.length) {
              const nwIdx = pWords[idxPos + 1];
              const nw = words[nwIdx];
              toks.push({ kind: 'doc', text: w.text, font: wFont, noSpace: false, wi });
              toks.push({ kind: 'ins', text: '-', font: wFont, noSpace: true, wi: -1 });
              toks.push({ kind: 'doc', text: nw.text, font: nw.font || domFont, noSpace: true, wi: nwIdx });
              const nextSpans = spanByWordStart.get(nwIdx);
              const nextSfx = nextSpans && nextSpans.find(s => s.type === 'suffix');
              if (nextSfx) {
                const sfx0 = nextSfx.insertWords[0] || '';
                if (sfx0) toks.push({ kind: 'ins', text: sfx0, font: nw.font || domFont, noSpace: true, wi: -1 });
                for (let k = 1; k < nextSfx.insertWords.length; k++) {
                  toks.push({ kind: 'ins', text: nextSfx.insertWords[k], font: domFont, noSpace: false, wi: -1 });
                }
              }
              idxPos += 2;
              pushInsertsAt(pWords[idxPos - 1] + 1);
              continue;
            }
          }
          toks.push({ kind: 'doc', text: w.text, font: wFont, noSpace: false, wi });
          idxPos++;
          pushInsertsAt(wi + 1);
        }

        // Measure and wrap tokens onto lines; tighten pitch slightly for heavily expanded paragraphs so they fit cleanly!
        const densePara = toks.length > pWords.length + 14;
        const effectivePitch = densePara ? Math.max(Math.round(fz * 1.46), Math.round(pitch * 0.78)) : pitch;
        let cx = para.firstLineX;
        let cy = paraStartY;
        let firstOnLine = true;
        let paraMaxOnPageY = paraStartY;
        for (let ti = 0; ti < toks.length; ti++) {
          const tk = toks[ti];
          let tw = 0;
          if (tk.kind === 'chardiff') {
            // Measure expanded char-diff width
            let segPos = 0;
            for (const op of tk.charOps) {
              if (op.op === 'ins') {
                if (op.at > segPos) tw += measureTextCached(tk.font, tk.text.slice(segPos, op.at));
                tw += measureTextCached(tk.font, op.text);
                segPos = op.at;
              } else if (op.op === 'del') {
                if (op.start > segPos) tw += measureTextCached(tk.font, tk.text.slice(segPos, op.start));
                tw += measureTextCached(tk.font, tk.text.slice(op.start, op.end));
                segPos = op.end;
              } else if (op.op === 'rep') {
                if (op.start > segPos) tw += measureTextCached(tk.font, tk.text.slice(segPos, op.start));
                tw += measureTextCached(tk.font, tk.text.slice(op.start, op.end));
                tw += measureTextCached(tk.font, op.insText || '');
                segPos = op.end;
              }
            }
            if (segPos < tk.text.length) tw += measureTextCached(tk.font, tk.text.slice(segPos));
          } else {
            tw = measureTextCached(tk.font, tk.text);
          }
          const gap = (firstOnLine || tk.noSpace) ? 0 : spaceW;
          if (!firstOnLine && cx + gap + tw > rightMargin) {
            cx = leftMargin;
            cy += effectivePitch;
            firstOnLine = true;
          }
          const drawX = cx + (firstOnLine || tk.noSpace ? 0 : spaceW);
          const cmd = { tk, x: drawX, baseY: cy, w: tw, fz, pitchUsed: effectivePitch };
          if (cy > pageBottomLimit) {
            carryCommands.push(cmd);
          } else {
            drawCommands.push(cmd);
            paraMaxOnPageY = Math.max(paraMaxOnPageY, cy);
            if (tk.wi >= 0) {
              expandedWordPos.set(tk.wi, { x: drawX, baseY: cy, w: tw, fz, font: tk.font, text: tk.text });
            }
          }
          cx = drawX + tw;
          firstOnLine = false;
        }
        cursorBaseY = Math.min(cy, pageBottomLimit);
        const bandBotY = Math.min(pageRect.height - 20, Math.max(paraMaxOnPageY, para.lastFl.line.baseY) + fz * 0.65);
        maskBands.push({ top: Math.max(0, Math.floor(bandTopY - 4)), bottom: Math.ceil(bandBotY + 6) });
        maxBottomY = Math.max(maxBottomY, bandBotY);
      }

      if (!maskBands.length) continue;

      const c = getOrCreateMarksCanvas(uid);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(pageRect.width));
      const h = Math.round(pageRect.height);
      const tw = Math.round(w * dpr);
      const th = Math.round(h * dpr);
      if (c.width !== tw || c.height !== th) {
        c.width = tw;
        c.height = th;
      }
      c.style.left = `${toX(pageRect.left)}px`;
      c.style.top = `${toY(pageRect.top)}px`;
      c.style.width = `${w}px`;
      c.style.height = `${h}px`;

      const ctx = c.getContext('2d');
      if (!ctx) continue;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      // Clean white paper mask STRICTLY over edited/shifted paragraph bands (clean paragraphs stay 100% native!)
      ctx.fillStyle = '#ffffff';
      const maskX = Math.max(0, leftMargin - 14);
      const maskW = Math.min(w, rightMargin - leftMargin + 36);
      for (const band of maskBands) {
        ctx.fillRect(maskX, band.top, maskW, Math.max(0, band.bottom - band.top));
      }

      // Paint mapped blue selection highlight over any selected words inside edited paragraphs
      const selRects = getSelectionRects();
      if (selRects.length > 0 && expandedWordPos.size > 0) {
        ctx.fillStyle = 'rgba(180, 213, 254, 0.55)';
        for (const [wi, pos] of expandedWordPos.entries()) {
          const rw = words[wi];
          if (!rw || !rw.fl || !rw.fl.rect) continue;
          const x1 = rw.fl.rect.left + rw.x;
          const y1 = rw.fl.rect.top + rw.y;
          const x2 = x1 + rw.w;
          const y2 = y1 + rw.h;
          for (const sr of selRects) {
            if (rectsIntersect(x1, y1, x2, y2, sr.left, sr.top, sr.right, sr.bottom)) {
              ctx.fillRect(pos.x - 1, pos.baseY - Math.round(pos.fz * 0.88), pos.w + 3, Math.round(pos.fz * 1.18));
              break;
            }
          }
        }
      }

      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';

      for (const cmd of drawCommands) {
        const { tk, x, baseY, w: tokW, fz } = cmd;
        const boxY = baseY - Math.round(fz * 0.86);
        const boxH = Math.round(fz * 1.12);
        ctx.font = tk.font;

        if (tk.kind === 'doc') {
          ctx.fillStyle = '#000000';
          ctx.fillText(tk.text, x, baseY);
        } else if (tk.kind === 'del') {
          drawRoundedRectPath(ctx, x - 1, boxY, tokW + 2, boxH, 2.5);
          ctx.fillStyle = 'rgba(220, 38, 38, 0.13)';
          ctx.fill();
          ctx.fillStyle = '#111111';
          ctx.fillText(tk.text, x, baseY);
          ctx.fillStyle = 'rgba(220, 38, 38, 0.85)';
          ctx.fillRect(x - 1, boxY + boxH * 0.54, tokW + 2, 1.65);
        } else if (tk.kind === 'rep-old') {
          drawRoundedRectPath(ctx, x - 1, boxY, tokW + 2, boxH, 2.5);
          ctx.fillStyle = 'rgba(234, 88, 12, 0.13)';
          ctx.fill();
          ctx.fillStyle = '#111111';
          ctx.fillText(tk.text, x, baseY);
          ctx.fillStyle = 'rgba(234, 88, 12, 0.85)';
          ctx.fillRect(x - 1, boxY + boxH * 0.54, tokW + 2, 1.65);
          ctx.save();
          ctx.strokeStyle = 'rgba(234, 88, 12, 0.58)';
          ctx.lineWidth = 1.35;
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          ctx.moveTo(x, boxY + boxH - 0.5);
          ctx.lineTo(x + tokW, boxY + boxH - 0.5);
          ctx.stroke();
          ctx.restore();
        } else if (tk.kind === 'rep-new') {
          drawRoundedRectPath(ctx, x - 1, boxY, tokW + 2, boxH, 2.5);
          ctx.fillStyle = 'rgba(234, 88, 12, 0.12)';
          ctx.fill();
          ctx.fillStyle = '#c2410c';
          ctx.fillText(tk.text, x, baseY);
          ctx.fillStyle = 'rgba(234, 88, 12, 0.65)';
          ctx.fillRect(x, boxY + boxH - 1.4, tokW, 1.4);
        } else if (tk.kind === 'ins') {
          drawRoundedRectPath(ctx, x - 1, boxY, tokW + 2, boxH, 2.5);
          ctx.fillStyle = 'rgba(22, 163, 74, 0.13)';
          ctx.fill();
          ctx.fillStyle = '#15803d';
          ctx.fillText(tk.text, x, baseY);
          ctx.fillStyle = 'rgba(22, 163, 74, 0.62)';
          ctx.fillRect(x, boxY + boxH - 1.4, tokW, 1.4);
        } else if (tk.kind === 'chardiff') {
          let sx = x;
          let segPos = 0;
          const paintPlain = (str) => {
            if (!str) return;
            ctx.fillStyle = '#000000';
            ctx.fillText(str, sx, baseY);
            sx += measureTextCached(tk.font, str);
          };
          for (const op of tk.charOps) {
            if (op.op === 'ins') {
              paintPlain(tk.text.slice(segPos, op.at));
              const sw = measureTextCached(tk.font, op.text);
              drawRoundedRectPath(ctx, sx - 0.5, boxY, sw + 1, boxH, 2);
              ctx.fillStyle = 'rgba(22, 163, 74, 0.16)';
              ctx.fill();
              ctx.fillStyle = '#15803d';
              ctx.fillText(op.text, sx, baseY);
              ctx.fillStyle = 'rgba(22, 163, 74, 0.72)';
              ctx.fillRect(sx, boxY + boxH - 1.4, sw, 1.4);
              sx += sw;
              segPos = op.at;
            } else if (op.op === 'del') {
              paintPlain(tk.text.slice(segPos, op.start));
              const ds = tk.text.slice(op.start, op.end);
              const sw = measureTextCached(tk.font, ds);
              drawRoundedRectPath(ctx, sx - 0.5, boxY, sw + 1, boxH, 2);
              ctx.fillStyle = 'rgba(220, 38, 38, 0.16)';
              ctx.fill();
              ctx.fillStyle = '#111111';
              ctx.fillText(ds, sx, baseY);
              ctx.fillStyle = 'rgba(220, 38, 38, 0.90)';
              ctx.fillRect(sx - 0.5, boxY + boxH * 0.54, sw + 1, 1.7);
              sx += sw;
              segPos = op.end;
            } else if (op.op === 'rep') {
              paintPlain(tk.text.slice(segPos, op.start));
              const ds = tk.text.slice(op.start, op.end);
              const dsw = measureTextCached(tk.font, ds);
              drawRoundedRectPath(ctx, sx - 0.5, boxY, dsw + 1, boxH, 2);
              ctx.fillStyle = 'rgba(234, 88, 12, 0.16)';
              ctx.fill();
              ctx.fillStyle = '#111111';
              ctx.fillText(ds, sx, baseY);
              ctx.fillStyle = 'rgba(234, 88, 12, 0.90)';
              ctx.fillRect(sx - 0.5, boxY + boxH * 0.54, dsw + 1, 1.7);
              sx += dsw;
              const is = op.insText || '';
              if (is) {
                const isw = measureTextCached(tk.font, is);
                drawRoundedRectPath(ctx, sx - 0.5, boxY, isw + 1, boxH, 2);
                ctx.fillStyle = 'rgba(234, 88, 12, 0.15)';
                ctx.fill();
                ctx.fillStyle = '#c2410c';
                ctx.fillText(is, sx, baseY);
                ctx.fillStyle = 'rgba(234, 88, 12, 0.72)';
                ctx.fillRect(sx, boxY + boxH - 1.4, isw, 1.4);
                sx += isw;
              }
              segPos = op.end;
            }
          }
          paintPlain(tk.text.slice(segPos));
        }
      }

      // Draw live mapped black caret if Google Docs' real caret sits inside an edited paragraph on this page!
      if (selRects.length === 0 && expandedWordPos.size > 0) {
        const caretEl =
          document.querySelector('#kix-current-user-cursor-caret.kix-cursor-caret') ||
          document.querySelector('.kix-cursor-caret');
        const cursorWrapper = caretEl ? caretEl.closest('.kix-cursor') : null;
        const caretVis = caretEl && (!cursorWrapper || (getComputedStyle(cursorWrapper).display !== 'none' && getComputedStyle(cursorWrapper).visibility !== 'hidden'));
        if (caretVis) {
          const cr = caretEl.getBoundingClientRect();
          if (cr && cr.height >= 6 && cr.top >= pageRect.top && cr.bottom <= pageRect.bottom) {
            const cLocalX = cr.left - pageRect.left;
            const cMidY = (cr.top - pageRect.top) + cr.height * 0.5;
            let bestWi = -1;
            let bestDist = Infinity;
            for (const wi of expandedWordPos.keys()) {
              const rw = words[wi];
              if (!rw || rw.fl.page.uid !== uid) continue;
              const wy = rw.fl.line.baseY - (rw.fontSize || 16) * 0.4;
              if (Math.abs(wy - cMidY) > (rw.fontSize || 16) * 0.95) continue;
              const dx = cLocalX < rw.x ? (rw.x - cLocalX) : (cLocalX > rw.x + rw.w ? (cLocalX - (rw.x + rw.w)) : 0);
              if (dx < bestDist && dx <= 12) {
                bestDist = dx;
                bestWi = wi;
              }
            }
            if (bestWi >= 0) {
              const rw = words[bestWi];
              const pos = expandedWordPos.get(bestWi);
              const frac = rw.w > 0 ? Math.max(0, Math.min(1, (cLocalX - rw.x) / rw.w)) : 0;
              const mappedX = pos.x + frac * pos.w;
              const caretH = Math.max(16, Math.round(pos.fz * 1.18));
              ctx.fillStyle = '#000000';
              ctx.fillRect(mappedX, pos.baseY - Math.round(pos.fz * 0.92), 1.8, caretH);
            }
          }
        }
      }

      outCanvases.push(c);
    }
    return outCanvases;
  }

  function repaintActivePageMarks(progress, toX, toY) {
    if (!state.activeLayout) return;
    const entry = lastPageDrawItems.get(state.activeLayout.pageUid);
    if (!entry) return;
    paintMarksOnPageCanvas(state.activeLayout.pageUid, entry.pageRect, entry.items, progress, state.activeLayout, toX, toY);
  }

  function computeWordStreamSig(flatLines) {
    let s = '';
    for (let i = 0; i < flatLines.length; i++) {
      const l = flatLines[i].line;
      s += Math.round(l.baseY) + ':' + Math.round(l.x) + ':' + l.text + '\n';
    }
    return s;
  }

  function renderLiveEdit() {
    try {
      renderLiveEditInner();
    } catch (err) {
      console.error('[DocMatica] renderLiveEdit error:', err);
    }
  }

  function renderLiveEditInner() {
    const renderT0 = performance.now();
    state.hoverTargets = [];
    state.animBindings = [];
    const isLiveCanvasMode = state.viewMode === 'live' || state.viewMode === 'updated';
    const isExpandedMode = state.viewMode === 'updated';
    if (state.isHidden || !isLiveCanvasMode || !state.targetText) {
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
          if (!state.didAutoRepaint) {
            state.didAutoRepaint = true;
            requestForceRepaint();
          }
        } else if (!state.hookInjectTried) {
          ensureMainHookInjected();
        } else {
          requestCanvasSnapshot();
        }
      }
      return;
    }

    // Content-based DP cache: 0.00ms DP on hover, caret moves, scrolling, and identical repaints!
    const contentSig = computeWordStreamSig(flatLines);
    const streamSig = `${state.semanticLenient ? 1 : 0}|${state.targetText.length}|${state.targetText.slice(0, 24)}|${contentSig}`;
    let stream;
    let dpMs = 0;
    if (cachedStreamObj && cachedStreamSig === streamSig && cachedStreamObj.flatLinesLen === flatLines.length) {
      // Refresh live page rects & word coords in O(N) without re-running DP!
      const rectByUid = new Map();
      for (const vp of validPages) rectByUid.set(vp.page.uid, vp);
      for (let li = 0; li < cachedStreamObj.bodyLines.length; li++) {
        const fl = cachedStreamObj.bodyLines[li];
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
      const dpT0 = performance.now();
      stream = Engine.alignVisibleCanvasToBlueprint(flatLines, state.targetText, {
        semanticLenient: state.semanticLenient
      });
      dpMs = performance.now() - dpT0;
      recordPerfSample('dpSamples', dpMs);
      stream.flatLinesLen = flatLines.length;
      cachedStreamSig = streamSig;
      cachedStreamObj = stream;

      // Log word-level text edits when Logs is ON
      if (state.logs.enabled) {
        const curW = stream.words.map(w => w.text);
        const prevW = state.logs.lastWordsArr;
        if (prevW.length > 0) {
          const diffs = [];
          const minL = Math.min(prevW.length, curW.length);
          let firstDiff = 0;
          while (firstDiff < minL && prevW[firstDiff] === curW[firstDiff]) firstDiff++;
          let endP = prevW.length - 1;
          let endC = curW.length - 1;
          while (endP >= firstDiff && endC >= firstDiff && prevW[endP] === curW[endC]) { endP--; endC--; }
          if (firstDiff <= endP || firstDiff <= endC) {
            const delS = prevW.slice(firstDiff, Math.min(endP + 1, firstDiff + 5)).join(' ');
            const insS = curW.slice(firstDiff, Math.min(endC + 1, firstDiff + 5)).join(' ');
            if (delS) diffs.push(`-"${delS}"`);
            if (insS) diffs.push(`+"${insS}"`);
            logEvent('text_change', `${diffs.join(' ')} | spans=${stream.spans.length} dp=${dpMs.toFixed(1)}ms`);
          }
        }
        state.logs.lastWordsArr = curW;
        state.logs.lastSpanCount = stream.spans.length;
      }
    }

    const {
      words,
      bodyLeftX,
      targetTokens,
      alignment,
      spans: rawSpans,
      paraStatuses,
      missingGaps
    } = stream;
    const spans = (rawSpans || []).filter(sp => !isSpanIgnored(sp, words));
    const { wordStates, wordTargetIdx } = alignment;

    const firstPageRect = validPages[0]?.rect;
    const pageRight = firstPageRect ? firstPageRect.right - 12 : window.innerWidth - 14;

    // Update live per-paragraph overrides for Preview & top progress meter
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

    const bodyIndents = paraStatuses
      .filter(ps => ps.targetPara.kind === 'body' && ps.firstLine)
      .map(ps => Math.max(0, ps.firstLine.line.x - (bodyLeftX || 96)))
      .filter(dx => dx < 90)
      .sort((a, b) => a - b);
    const bodyFirstIndent = bodyIndents.length
      ? (bodyIndents[Math.floor(bodyIndents.length / 2)] >= 20 ? bodyIndents[Math.floor(bodyIndents.length / 2)] : 0)
      : 0;

    // 1. Track paragraph completions & revision progress for Reflective Pacing
    trackParagraphCompletionsForReread(stream);
    trackRevisionProgressForPace(stream);
    const ghostPlan = computeCursorGhost(stream, edRect);
    const paceBeat = applyReflectivePacing(ghostPlan);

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

    // 2. Resolve active in-canvas reflow expansion (CURSOR ALWAYS takes priority over mouse hover!)
    //    In Expanded mode: zero hover/replace reflow jumping — every edit is already shown inline above!
    let expansionReq = null;
    if (!state.isMouseDown && !hasActiveTextSelection()) {
      if (!paceBeat && ghostPlan && (ghostPlan.mode === 'inline' || (!isExpandedMode && ghostPlan.mode === 'touching-replace'))) {
        expansionReq = ghostPlan.expansionReq;
        // Clear any stale hover state so cursor expansion never jitters between gray (cursor) and green (hover)
        if (state.activeHoverKey) {
          state.activeHoverKey = null;
          state.activeHoverKind = null;
          state.hoverAnchorBox = null;
        }
      }

      if (!isExpandedMode && !expansionReq && state.activeHoverKey) {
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
          } else if (sp.type === 'prefix' && sp.insertWords.length > 0) {
            const w = words[sp.wordStart];
            if (w) {
              expansionReq = {
                key,
                source: 'hover',
                kind: 'insert',
                paraIdx: editParaIdx,
                page: w.fl.page,
                canvasEl: w.fl.canvasEl,
                pageRect: w.fl.rect,
                anchorWordIdx: sp.wordStart - 1,
                insertLine: w.fl,
                insertStartX: w.x,
                expandedText: sp.insertWords.join(' '),
                noLeadingSpace: true,
                noTrailingSpace: Boolean(sp.noTrailingSpace),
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
                isAdditivePrefix: true,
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
    }

    const activeLayout = expansionReq ? computeExpansionLayout(stream, expansionReq) : null;
    state.activeLayout = activeLayout;

    // Log caret & active diff op when Logs is ON
    if (state.logs.enabled && ghostPlan && ghostPlan.debugInfo) {
      const di = ghostPlan.debugInfo;
      const expSummary = activeLayout ? `${activeLayout.source}:${activeLayout.kind}("${(expansionReq.expandedText || '').slice(0, 32)}")` : (paceBeat ? `pace:${paceBeat.kind}` : 'none');
      const sig = `${di.lineIdx}|${di.slot}|${di.touched}|${expSummary}`;
      if (sig !== state.logs.lastCaretSig) {
        state.logs.lastCaretSig = sig;
        logEvent('caret', `line=${di.lineIdx} slot=${di.slot} ctx="${di.leftW}|${di.rightW}" near=${di.nearSpan} expand=${expSummary}`);
      }
    }

    const liveChildren = [];

    // EXPANDED MODE: render true in-canvas inline reflow of ALL edits on every visible page at once!
    // Looks 100% like the real Google Doc (same font, spacing, margins) with all additions & replacements
    // expanded inline and ZERO hover/cursor jumping ever.
    if (isExpandedMode) {
      stopExpansionAnim();
      state.activeLayout = null;
      state.animCanvasEl = null;
      state.animKey = null;
      state.animProgress = 0;
      state.animTarget = 0;
      const expandedCanvases = paintExpandedCanvasPages(validPages, words, spans, bodyLeftX, toX, toY);
      for (const ec of expandedCanvases) liveChildren.push(ec);

      // Still show left-margin Ignore button when text is selected!
      const selRects = getSelectionRects();
      if (selRects.length > 0 && spans.length > 0) {
        const selSpans = findSpansInSelection(spans, words, selRects);
        if (selSpans.length > 0) {
          const firstSel = selRects[0];
          let selPageRect = validPages[0]?.rect;
          for (const vp of validPages) {
            if (firstSel.top >= vp.rect.top - 20 && firstSel.top <= vp.rect.bottom + 20) {
              selPageRect = vp.rect;
              break;
            }
          }
          if (selPageRect) {
            const btn = document.createElement('button');
            btn.className = 'dm-ignore-btn';
            btn.type = 'button';
            btn.textContent = selSpans.length > 1 ? `Ignore (${selSpans.length})` : 'Ignore';
            btn.title = 'Ignore all highlighted schematic changes in your selection';
            btn.style.left = `${toX(Math.max(edRect.left + 8, selPageRect.left + 12))}px`;
            btn.style.top = `${toY(Math.max(selPageRect.top + 8, firstSel.top - 2))}px`;
            btn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
            btn.addEventListener('click', (e) => {
              e.preventDefault();
              e.stopPropagation();
              let added = 0;
              for (const sp of selSpans) {
                const sig = makeIgnoreSig(sp, words);
                if (sig && !state.ignoredSigs.has(sig)) { state.ignoredSigs.add(sig); added++; }
              }
              if (added > 0) {
                Storage.set(STORAGE_KEY_IGNORED, [...state.ignoredSigs]);
                showToast(`Ignored ${added} change${added > 1 ? 's' : ''} ✓`);
                renderLiveEdit();
              }
            });
            liveChildren.push(btn);
          }
        }
      }

      activeLiveLayer.replaceChildren(...liveChildren);
      if (anchor) {
        $liveLayer.innerHTML = '';
        lastRenderedLayoutSig = getMountedCanvasSignature(anchor);
      } else if ($scrollLive) {
        $scrollLive.innerHTML = '';
      }
      recordPerfSample('renderSamples', performance.now() - renderT0);
      return;
    }

    // Inline filling countdown ring beside caret when Pace is holding the next reveal
    if (paceBeat && !activeLayout && paceBeat.caretPos) {
      const ringW = 78;
      const rawLeft = paceBeat.caretPos.left + 10;
      const clampedLeft = Math.max(edRect.left + 8, Math.min(pageRight - ringW, rawLeft));
      const caretH = paceBeat.caretPos.height || 18;
      const rawTop = paceBeat.caretPos.top + Math.round((caretH - 22) / 2);
      const ringEl = createInlinePaceRingEl(paceBeat, toX(clampedLeft), toY(rawTop));
      liveChildren.push(ringEl);
    } else {
      state.pace.activeRingProgress = null;
      state.pace.activeRingSec = null;
    }

    let expandCanvas = null;
    let shouldAnimateOpen = false;
    if (activeLayout) {
      expandCanvas = persistentExpandCanvas;
      liveChildren.push(expandCanvas);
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

    // Collect draw items per visible page (rendered onto ONE Retina canvas per page — ZERO 250-node DOM churn!)
    const pageItemsMap = new Map();
    for (const vp of validPages) {
      pageItemsMap.set(vp.page.uid, { pageRect: vp.rect, items: [] });
    }
    function pushPageItem(uid, pageRect, item) {
      let bucket = pageItemsMap.get(uid);
      if (!bucket) {
        bucket = { pageRect, items: [] };
        pageItemsMap.set(uid, bucket);
      }
      bucket.items.push(item);
    }

    const isActiveTypingWord = (idx) => ghostPlan && ghostPlan.activeTypingWordIdx === idx;
    const isSkippedCursorWord = (idx) => ghostPlan && ghostPlan.skipWordIdx === idx;
    const missingGapSlots = new Set(missingGaps.map(g => g.slot));
    const renderedSlotMarkers = new Set();

    // 3. Collect all edit marks into per-page draw lists (NO left-margin % badges, NO red Delete tooltip!)
    for (const sp of spans) {
      const spanKey = makeSpanKey(sp);
      const isHovered = state.activeHoverKey === spanKey;

      if (sp.type === 'space' && sp.wordStart >= 0 && words[sp.wordStart]) {
        // Missing space inside a glued word (e.g. "Thisconnects" -> green ␣ marker between "This" and "connects")
        const w = words[sp.wordStart];
        if (isActiveTypingWord(sp.wordStart) || isSkippedCursorWord(sp.wordStart)) continue;
        const rect = w.fl.rect;
        const fz = w.fontSize || w.fl.line.fontSize || 15;
        const font = w.font || w.fl.line.font || `${fz}px Arial`;
        const uniformH = Math.max(15, Math.round(fz * 1.18));
        const localTopY = w.fl.line.baseY - Math.round(fz * 0.92);
        const lowerShiftY = getLowerParaShiftY(w.fl);
        const rf = activeLayout ? activeLayout.reflowedWordMap.get(w) : null;
        const shiftMode = rf ? 'shift' : (lowerShiftY > 0.5 ? 'shift' : 'none');
        const dx = rf ? (rf.dstX - rf.srcX) : 0;
        const dy = rf ? (rf.dstBaseY - rf.srcBaseY) : lowerShiftY;
        const rawTotalW = measureTextCached(font, w.text);
        const charScale = rawTotalW > 0 ? w.w / rawTotalW : 1;
        for (const splitAt of (sp.splitIndices || [])) {
          const cxLocal = w.x + measureTextCached(font, w.text.slice(0, splitAt)) * charScale;
          pushPageItem(w.fl.page.uid, rect, {
            kind: 'char-ins',
            style: 'caret',
            x: cxLocal,
            y: localTopY,
            w: 2,
            h: uniformH,
            text: '␣',
            hovered: isHovered,
            expanded: false,
            shiftMode,
            dx,
            dy
          });
        }
      } else if (sp.type === 'chardiff' && sp.wordStart >= 0 && words[sp.wordStart]) {
        const w = words[sp.wordStart];
        if (isActiveTypingWord(sp.wordStart) || isSkippedCursorWord(sp.wordStart)) continue;
        const rect = w.fl.rect;
        const fz = w.fontSize || w.fl.line.fontSize || 15;
        const font = w.font || w.fl.line.font || `${fz}px Arial`;
        const uniformH = Math.max(15, Math.round(fz * 1.18));
        const localTopY = w.fl.line.baseY - Math.round(fz * 0.92);
        const lowerShiftY = getLowerParaShiftY(w.fl);
        const rf = activeLayout ? activeLayout.reflowedWordMap.get(w) : null;
        const shiftMode = rf ? 'shift' : (lowerShiftY > 0.5 ? 'shift' : 'none');
        const dx = rf ? (rf.dstX - rf.srcX) : 0;
        const dy = rf ? (rf.dstBaseY - rf.srcBaseY) : lowerShiftY;
        const isExpanded = Boolean(activeLayout && activeLayout.key === spanKey);

        const rawTotalW = measureTextCached(font, w.text);
        const charScale = rawTotalW > 0 ? w.w / rawTotalW : 1;
        const charX = (k) => w.x + measureTextCached(font, w.text.slice(0, k)) * charScale;
        const nextWOnLine = sp.wordStart + 1 < words.length && words[sp.wordStart + 1].fl === w.fl ? words[sp.wordStart + 1] : null;

        for (const op of (sp.charOps || [])) {
          if (op.op === 'del') {
            const x0 = charX(op.start) - 0.5;
            const x1 = charX(op.end) + 0.5;
            pushPageItem(w.fl.page.uid, rect, {
              kind: 'char-del',
              x: x0,
              y: localTopY,
              w: Math.max(4, x1 - x0),
              h: uniformH,
              hovered: isHovered,
              shiftMode,
              dx,
              dy
            });
          } else if (op.op === 'rep') {
            const x0 = charX(op.start) - 0.5;
            const x1 = charX(op.end) + 0.5;
            pushPageItem(w.fl.page.uid, rect, {
              kind: 'char-rep',
              x: x0,
              y: localTopY,
              w: Math.max(5, x1 - x0),
              h: uniformH,
              repText: op.insText || '',
              hovered: isHovered,
              expanded: isExpanded,
              shiftMode,
              dx,
              dy
            });
          } else if (op.op === 'ins') {
            const cxLocal = charX(op.at);
            const atLineEnd = op.at === w.text.length && !nextWOnLine;
            if (atLineEnd) {
              const fam = font.replace(/^[\d.]+px\s*/, '');
              const insFont = `600 ${Math.max(11, Math.round(fz))}px ${fam}`;
              const bw = Math.max(5, measureTextCached(insFont, op.text) + 2);
              pushPageItem(w.fl.page.uid, rect, {
                kind: 'char-ins',
                style: 'inline',
                x: cxLocal + 0.5,
                y: w.fl.line.baseY - Math.round(fz * 0.78),
                w: bw,
                h: Math.round(fz * 1.04),
                baseY: w.fl.line.baseY,
                text: op.text,
                font: insFont,
                hovered: isHovered,
                expanded: isExpanded,
                shiftMode,
                dx,
                dy
              });
            } else {
              // Caret stem + compact superscript green badge in inter-line whitespace (zero letter overlap!)
              pushPageItem(w.fl.page.uid, rect, {
                kind: 'char-ins',
                style: 'caret',
                x: op.at === 0 ? cxLocal - 0.5 : (op.at === w.text.length ? cxLocal + 0.5 : cxLocal),
                y: localTopY,
                w: 2,
                h: uniformH,
                text: op.text,
                hovered: isHovered,
                expanded: isExpanded,
                shiftMode,
                dx,
                dy
              });
            }
          }
        }

        const screenLeft = toX(rect.left + w.x - 4);
        const screenTop = toY(rect.top + localTopY);
        state.hoverTargets.push({
          key: spanKey,
          left: screenLeft + dx,
          top: screenTop + dy - 12,
          right: screenLeft + dx + w.w + 10,
          bottom: screenTop + dy + uniformH + 4,
          kind: 'chardiff',
          anchored: isAnchored
        });
      } else if (sp.type === 'replace' || sp.type === 'delete') {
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
          const localTopY = grp.fl.line.baseY - Math.round(fz * 0.92);
          const localLeftX = startW.x - 1;
          const wBox = Math.max(4, (endW.x + endW.w + 1) - localLeftX);
          const isLastGrp = gi === origGroups.length - 1;
          const isExpandedReplace =
            isReplace &&
            activeLayout &&
            (activeLayout.key === spanKey ||
              (activeLayout.source === 'cursor-replace' && activeLayout.key === `cursor-rep:${sp.wordEnd}`));

          let shiftMode = 'none', dx = 0, dy = 0;
          if (inReflowTail) {
            if (wrappedInReflow) {
              shiftMode = 'fade-out';
            } else {
              const rfStart = activeLayout.reflowedWordMap.get(startW);
              dx = rfStart ? (rfStart.dstX - rfStart.srcX) : 0;
              if (Math.abs(dx) > 0.5) shiftMode = 'shift';
            }
          } else if (lowerShiftY > 0.5) {
            shiftMode = 'shift';
            dy = lowerShiftY;
          }

          pushPageItem(grp.fl.page.uid, rect, {
            kind: isReplace ? 'rep' : 'del',
            x: localLeftX,
            y: localTopY,
            w: wBox,
            h: uniformH,
            hovered: isHovered,
            showPip: isReplace && isLastGrp,
            expandedLabel: (isExpandedMode && isReplace && isLastGrp) ? scopeInsertWordsForPreview(sp).join(' ') : '',
            expanded: isExpandedReplace,
            shiftMode,
            dx,
            dy
          });

          if (!inReflowTail || !wrappedInReflow) {
            const sLeft = toX(rect.left + localLeftX);
            const sTop = toY(rect.top + localTopY);
            state.hoverTargets.push({
              key: spanKey,
              left: sLeft + dx - 4,
              top: sTop + dy - (isReplace && isLastGrp ? 12 : 4),
              right: sLeft + dx + wBox + (isReplace && isLastGrp ? 10 : 4),
              bottom: sTop + dy + uniformH + 4,
              kind: sp.type,
              anchored: isAnchored
            });
          }
        });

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
            const ly = eg.baseY - Math.round(fz * 0.92);
            const lx = firstRf.dstX - 1;
            const lw = Math.max(4, (lastRf.dstX + lastRf.srcW + 1) - lx);
            const isLastEg = egi === expGroups.length - 1;
            pushPageItem(activeLayout.pageUid, activeLayout.pageRect, {
              kind: isReplace ? 'rep' : 'del',
              x: lx,
              y: ly,
              w: lw,
              h: uniformH,
              hovered: isHovered,
              showPip: isReplace && isLastEg,
              expanded: false,
              shiftMode: 'fade-in',
              dx: 0,
              dy: 0
            });
          });
        }
      } else if (sp.type === 'insert' || sp.type === 'suffix' || sp.type === 'prefix' || sp.type === 'join') {
        const slot = sp.slot;
        if (sp.type === 'insert' && missingGapSlots.has(slot)) {
          const prevTargetIdx = slot > 0 ? wordTargetIdx[slot - 1] : -1;
          const prevParaIdx = prevTargetIdx >= 0 ? targetTokens[prevTargetIdx].paraIdx : -1;
          const hasSameParaTokens = sp.insertTokens.some(tk => tk.paraIdx === prevParaIdx);
          if (!hasSameParaTokens) continue;
        }

        let localCx = 0, localCTop = 0, cH = 16;
        let anchorWord = null;
        let anchorFl = null;
        let inlineCharText = '';
        let inlineStyle = 'inline'; // 'inline' (tight in gap/baseline) | 'caret' (stem + badge above)
        let inlineBoxW = 0;
        let inlineBaseY = 0;

        if (sp.type === 'prefix' && words[sp.wordStart]) {
          // LEFT-side additive prefix (e.g. green "German-" right before "occupied")
          anchorWord = words[sp.wordStart];
          anchorFl = anchorWord.fl;
          const fz = anchorWord.fontSize || anchorFl.line.fontSize || 15;
          inlineBaseY = anchorWord.baseY || anchorFl.line.baseY;
          localCx = anchorWord.x - 1.5;
          localCTop = inlineBaseY - Math.round(fz * 0.92);
          cH = Math.max(15, Math.round(fz * 1.18));
          const pfxStr = sp.insertWords.length === 1 ? sp.insertWords[0] : '';
          if (pfxStr && /^["'\u201C\u2018(\[]+$/.test(pfxStr)) {
            const fam = anchorWord.font ? anchorWord.font.replace(/^[\d.]+px\s*/, '') : 'Arial';
            const pFont = `600 ${Math.max(11, Math.round(fz))}px ${fam}`;
            inlineBoxW = Math.max(4.5, measureTextCached(pFont, pfxStr) + 1.5);
            localCx = anchorWord.x - inlineBoxW + 0.5;
            localCTop = inlineBaseY - Math.round(fz * 0.78);
            cH = Math.round(fz * 1.04);
            inlineCharText = pfxStr;
            inlineStyle = 'inline';
          }
          renderedSlotMarkers.add(slot);
        } else if (sp.type === 'join' && words[sp.wordStart] && words[sp.wordEnd]) {
          const lw = words[sp.wordStart];
          const rw = words[sp.wordEnd];
          anchorWord = lw;
          anchorFl = lw.fl;
          const fz = lw.fontSize || lw.fl.line.fontSize || 15;
          const sameLine = lw.fl === rw.fl;
          const gap = sameLine ? Math.max(3, rw.x - (lw.x + lw.w)) : 6;
          inlineBoxW = Math.max(4, Math.min(gap, 6));
          localCx = sameLine ? (lw.x + lw.w + rw.x) / 2 - inlineBoxW * 0.5 : lw.x + lw.w + 0.5;
          inlineBaseY = lw.fl.line.baseY;
          localCTop = inlineBaseY - Math.round(fz * 0.78);
          cH = Math.round(fz * 1.04);
          inlineCharText = '-';
          inlineStyle = 'inline';
        } else if (sp.type === 'suffix' && words[sp.wordStart]) {
          anchorWord = words[sp.wordStart];
          anchorFl = anchorWord.fl;
          const fz = anchorWord.fontSize || anchorFl.line.fontSize || 15;
          const nextW = sp.wordStart + 1 < words.length && words[sp.wordStart + 1].fl === anchorFl ? words[sp.wordStart + 1] : null;
          const availGap = nextW ? Math.max(0, nextW.x - (anchorWord.x + anchorWord.w)) : 999;
          inlineBaseY = anchorWord.baseY || anchorFl.line.baseY;
          localCTop = inlineBaseY - Math.round(fz * 0.92);
          cH = Math.max(15, Math.round(fz * 1.18));

          const firstSfx = sp.insertWords[0] || '';
          const isPurePunct = sp.insertWords.length === 1 && /^[,.;:!?)\]"'\u201D\u2019]+$/.test(firstSfx);
          if (isPurePunct) {
            const fam = anchorWord.font ? anchorWord.font.replace(/^[\d.]+px\s*/, '') : 'Arial';
            const pFont = `600 ${Math.max(11, Math.round(fz))}px ${fam}`;
            const txtW = measureTextCached(pFont, firstSfx);
            inlineBoxW = nextW ? Math.max(4.5, Math.min(Math.max(4.5, availGap - 0.5), txtW + 1.5)) : Math.max(5, txtW + 2);
            // Snug right against anchorWord's trailing edge, strictly before nextW
            localCx = anchorWord.x + anchorWord.w - 0.5;
            if (nextW && localCx + inlineBoxW > nextW.x - 0.5) {
              localCx = Math.max(anchorWord.x + anchorWord.w - 1.2, nextW.x - inlineBoxW - 0.5);
            }
            localCTop = inlineBaseY - Math.round(fz * 0.78);
            cH = Math.round(fz * 1.04);
            inlineCharText = firstSfx;
            inlineStyle = 'inline';
          } else if (sp.insertWords.length === 1 && firstSfx.length <= 4) {
            if (!nextW) {
              const fam = anchorWord.font ? anchorWord.font.replace(/^[\d.]+px\s*/, '') : 'Arial';
              const sFont = `600 ${Math.max(11, Math.round(fz))}px ${fam}`;
              inlineBoxW = Math.max(6, measureTextCached(sFont, firstSfx) + 2.5);
              localCx = anchorWord.x + anchorWord.w + 0.5;
              localCTop = inlineBaseY - Math.round(fz * 0.78);
              cH = Math.round(fz * 1.04);
              inlineCharText = firstSfx;
              inlineStyle = 'inline';
            } else {
              // Between two words (~4px gap): thin green stem + compact badge above gap (never overlaps next word!)
              localCx = anchorWord.x + anchorWord.w + Math.min(1.5, availGap * 0.35);
              inlineCharText = firstSfx;
              inlineStyle = 'caret';
            }
          } else if (sp.insertWords.length > 1 && firstSfx.length <= 3) {
            localCx = anchorWord.x + anchorWord.w + Math.min(1.5, availGap * 0.35);
            inlineCharText = `${firstSfx}+`;
            inlineStyle = 'caret';
          } else {
            localCx = anchorWord.x + anchorWord.w + 1.0;
          }
          renderedSlotMarkers.add(slot);
        } else {
          // Avoid stacking a '+' tick on top of a suffix badge at the exact same slot
          if (renderedSlotMarkers.has(slot)) continue;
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
            localCx = anchorWord.x - 3;
            localCTop = anchorWord.y - 1;
            cH = anchorWord.h + 2;
          } else if (slot > 0 && words[slot - 1]) {
            anchorWord = words[slot - 1];
            anchorFl = anchorWord.fl;
            // Place tick cleanly right after the previous word (before the trailing space!)
            localCx = anchorWord.x + anchorWord.w + 1.0;
            localCTop = anchorWord.y - 1;
            cH = anchorWord.h + 2;
          } else if (words.length > 0) {
            anchorWord = words[0];
            anchorFl = anchorWord.fl;
            localCx = anchorWord.x - 3;
            localCTop = anchorWord.y - 1;
            cH = anchorWord.h + 2;
          } else continue;
          renderedSlotMarkers.add(slot);
        }

        const screenCx = anchorFl.rect.left + localCx;
        const screenCTop = anchorFl.rect.top + localCTop;
        if (
          ((activeLayout && activeLayout.source === 'cursor') || paceBeat) &&
          ghostPlan?.caretPos &&
          Math.abs(screenCx - ghostPlan.caretPos.left) < 16 &&
          Math.abs(screenCTop - ghostPlan.caretPos.top) < 18
        ) continue;

        const isSpanExpanded = Boolean(activeLayout && activeLayout.key === spanKey);
        const rfTick = activeLayout && anchorWord ? activeLayout.reflowedWordMap.get(anchorWord) : null;
        const tickLowerShiftY = getLowerParaShiftY(anchorFl);
        const tickDx = rfTick ? (rfTick.dstX - rfTick.srcX) : 0;
        const tickDy = rfTick ? (rfTick.dstBaseY - rfTick.srcBaseY) : tickLowerShiftY;
        const shiftMode = (Math.abs(tickDx) > 0.5 || Math.abs(tickDy) > 0.5) ? 'shift' : 'none';

        if (inlineCharText) {
          const fz = Math.max(11, Math.round(anchorWord?.fontSize || anchorFl?.line?.fontSize || 15));
          const fam = anchorWord?.font ? anchorWord.font.replace(/^[\d.]+px\s*/, '') : 'Arial';
          const cFont = `600 ${fz}px ${fam}`;
          const bw = inlineStyle === 'caret' ? 14 : (inlineBoxW || Math.max(5, measureTextCached(cFont, inlineCharText) + 2));
          pushPageItem(anchorFl.page.uid, anchorFl.rect, {
            kind: 'char-ins',
            style: inlineStyle,
            x: localCx,
            y: localCTop,
            w: bw,
            h: Math.max(13, cH),
            baseY: inlineBaseY || anchorFl.line.baseY,
            text: inlineCharText,
            font: cFont,
            hovered: isHovered,
            expanded: isSpanExpanded,
            shiftMode,
            dx: tickDx,
            dy: tickDy
          });
          // Forgiving hover hitbox even on inline suffixes so hovering expands any multi-word suffix cleanly!
          const sx = toX(screenCx);
          const sy = toY(screenCTop);
          state.hoverTargets.push({
            key: spanKey,
            left: sx + tickDx - (inlineStyle === 'caret' ? 12 : 8),
            top: sy + tickDy - (inlineStyle === 'caret' ? 14 : 8),
            right: sx + tickDx + (inlineStyle === 'caret' ? 12 : bw + 8),
            bottom: sy + tickDy + cH + 6,
            kind: sp.type,
            anchored: isAnchored
          });
        } else {
          pushPageItem(anchorFl.page.uid, anchorFl.rect, {
            kind: 'tick',
            x: localCx,
            y: localCTop,
            w: 2,
            h: Math.max(13, cH),
            hovered: isHovered,
            expandedLabel: isExpandedMode ? scopeInsertWordsForPreview(sp).join(' ') : '',
            expanded: isSpanExpanded,
            shiftMode,
            dx: tickDx,
            dy: tickDy
          });
          const sx = toX(screenCx);
          const sy = toY(screenCTop);
          state.hoverTargets.push({
            key: spanKey,
            left: sx + tickDx - 16,
            top: sy + tickDy - 14,
            right: sx + tickDx + 16,
            bottom: sy + tickDy + cH + 6,
            kind: sp.type,
            anchored: isAnchored
          });
        }
      }
    }

    // 3b. Flag accidental double spaces ONLY between matched words with NO active insert/caret in that gap
    for (let wi = 0; wi + 1 < words.length; wi++) {
      if (wordStates[wi] !== 'matched' || wordStates[wi + 1] !== 'matched') continue;
      if (alignment.slotGhosts[wi + 1] && alignment.slotGhosts[wi + 1].length > 0) continue;
      const w1 = words[wi], w2 = words[wi + 1];
      if (w1.fl !== w2.fl) continue;
      const gap = w2.x - (w1.x + w1.w);
      const fz = w1.fl.line.fontSize || 15;
      if (gap >= fz * 0.56 && gap <= fz * 2.2) {
        if (ghostPlan?.caretPos && Math.abs(ghostPlan.caretPos.top - (w1.fl.rect.top + w1.y)) < 18) {
          const cx = ghostPlan.caretPos.left - w1.fl.rect.left;
          if (cx >= w1.x + w1.w - 3 && cx <= w2.x + 3) continue;
        }
        const rf1 = activeLayout ? activeLayout.reflowedWordMap.get(w1) : null;
        const dsLowerY = getLowerParaShiftY(w1.fl);
        const dx = rf1 ? (rf1.dstX - rf1.srcX) : 0;
        const dy = rf1 ? (rf1.dstBaseY - rf1.srcBaseY) : dsLowerY;
        pushPageItem(w1.fl.page.uid, w1.fl.rect, {
          kind: 'del',
          x: w1.x + w1.w + 1,
          y: w1.fl.line.baseY - Math.round(fz * 0.92),
          w: Math.max(4, gap - 2),
          h: Math.max(15, Math.round(fz * 1.18)),
          hovered: false,
          shiftMode: (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) ? 'shift' : 'none',
          dx,
          dy
        });
      }
    }

    // 3c. Missing-paragraph insertion markers (NO left-margin 0% badges!)
    for (const gap of missingGaps) {
      const pos = resolveMissingGapPosition(gap, bodyLeftX, bodyFirstIndent);
      if (!pos) continue;
      const { refFl, tickX, tickLocalX, gapTop, gapBaseY, cH } = pos;
      const gKey = makeGapKey(gap);
      const isHovered = state.activeHoverKey === gKey;
      const gapShiftY = (activeLayout && activeLayout.key === gKey) ? 0 : getLowerBaseYShiftY(refFl.page.uid, gapBaseY);
      const hideTick =
        (activeLayout &&
          activeLayout.source === 'cursor' &&
          activeLayout.isMissingGap &&
          activeLayout.paraIdx === gap.targetPara.idx) ||
        (paceBeat && ghostPlan?.paraIdx === gap.targetPara.idx);

      if (!hideTick) {
        const isGapExpanded = Boolean(activeLayout && activeLayout.key === gKey);
        pushPageItem(refFl.page.uid, refFl.rect, {
          kind: 'tick',
          x: tickLocalX,
          y: gapTop - refFl.rect.top,
          w: 2,
          h: cH,
          hovered: isHovered,
          expandedLabel: isExpandedMode ? (gap.targetPara?.text || '') : '',
          expanded: isGapExpanded,
          shiftMode: gapShiftY > 0.5 ? 'shift' : 'none',
          dx: 0,
          dy: gapShiftY
        });

        const localTickX = toX(tickX);
        const localGapTop = toY(gapTop);
        state.hoverTargets.push({
          key: gKey,
          left: localTickX - 18,
          top: localGapTop + gapShiftY - 14,
          right: localTickX + 18,
          bottom: localGapTop + gapShiftY + cH + 6,
          kind: 'missing-gap',
          anchored: isAnchored
        });
      }
    }

    // Paint 1 crisp Retina canvas per visible page!
    lastPageDrawItems = pageItemsMap;
    for (const [uid, entry] of pageItemsMap.entries()) {
      const canvas = paintMarksOnPageCanvas(uid, entry.pageRect, entry.items, state.animProgress, activeLayout, toX, toY);
      liveChildren.push(canvas);
    }

    // 3d. Selection Ignore button in left margin (where % tags used to be) when selected text has active edits!
    const selRects = getSelectionRects();
    if (selRects.length > 0 && spans.length > 0) {
      const selSpans = findSpansInSelection(spans, words, selRects);
      if (selSpans.length > 0) {
        const firstSel = selRects[0];
        let selPageRect = validPages[0]?.rect;
        for (const vp of validPages) {
          if (firstSel.top >= vp.rect.top - 20 && firstSel.top <= vp.rect.bottom + 20) {
            selPageRect = vp.rect;
            break;
          }
        }
        if (selPageRect) {
          const btn = document.createElement('button');
          btn.className = 'dm-ignore-btn';
          btn.type = 'button';
          btn.textContent = selSpans.length > 1 ? `Ignore (${selSpans.length})` : 'Ignore';
          btn.title = 'Ignore all highlighted schematic changes in your selection';
          btn.style.left = `${toX(Math.max(edRect.left + 8, selPageRect.left + 12))}px`;
          btn.style.top = `${toY(Math.max(selPageRect.top + 8, firstSel.top - 2))}px`;
          btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            let added = 0;
            for (const sp of selSpans) {
              const sig = makeIgnoreSig(sp, words);
              if (sig && !state.ignoredSigs.has(sig)) {
                state.ignoredSigs.add(sig);
                added++;
              }
            }
            if (added > 0) {
              Storage.set(STORAGE_KEY_IGNORED, [...state.ignoredSigs]);
              logEvent('toolbar', `ignore_selection count=${added} totalIgnored=${state.ignoredSigs.size}`);
              showToast(`Ignored ${added} change${added > 1 ? 's' : ''} ✓`);
              renderLiveEdit();
            }
          });
          liveChildren.push(btn);
        }
      }
    }

    // Atomic DOM update with only ~2-4 canvas nodes total (instead of 250+ DOM divs!)
    activeLiveLayer.replaceChildren(...liveChildren);
    if (anchor) {
      $liveLayer.innerHTML = '';
      lastRenderedLayoutSig = getMountedCanvasSignature(anchor);
    } else if ($scrollLive) {
      $scrollLive.innerHTML = '';
    }

    // 4. Paint or smoothly animate the in-canvas reflow compositor
    if (activeLayout && expandCanvas) {
      if (shouldAnimateOpen) {
        paintCanvasExpansion(expandCanvas, activeLayout, state.animProgress, toX, toY);
        startExpansionAnim(1, activeLayout.source === 'hover' ? 120 : 95);
      } else {
        paintCanvasExpansion(expandCanvas, activeLayout, state.animProgress, toX, toY);
      }
    }

    recordPerfSample('renderSamples', performance.now() - renderT0);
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

  function buildIgnoredFilteredAlignment(stream) {
    const { words, alignment, spans } = stream;
    const ignoredWordIdxSet = new Set();
    const ignoredTargetIdxSet = new Set();
    if (!state.ignoredSigs || state.ignoredSigs.size === 0 || !spans || spans.length === 0) {
      return { effAlignment: alignment, ignoredWordIdxSet, ignoredTargetIdxSet };
    }
    let anyIgnored = false;
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i];
      if (!isSpanIgnored(sp, words)) continue;
      anyIgnored = true;
      if (sp.wordStart >= 0 && sp.wordEnd >= sp.wordStart) {
        for (let w = sp.wordStart; w <= sp.wordEnd; w++) {
          ignoredWordIdxSet.add(w);
        }
      }
      if (sp.insertTokens && sp.insertTokens.length > 0) {
        for (let k = 0; k < sp.insertTokens.length; k++) {
          const tk = sp.insertTokens[k];
          if (tk && tk.idx !== undefined) ignoredTargetIdxSet.add(tk.idx);
        }
      }
    }
    if (!anyIgnored) {
      return { effAlignment: alignment, ignoredWordIdxSet, ignoredTargetIdxSet };
    }
    const effWordStates = alignment.wordStates.slice();
    for (const w of ignoredWordIdxSet) {
      if (w >= 0 && w < effWordStates.length) effWordStates[w] = 'matched';
    }
    const effSlotGhosts = alignment.slotGhosts.map((arr) => {
      if (!arr || arr.length === 0) return arr;
      let changed = false;
      for (let k = 0; k < arr.length; k++) {
        if (arr[k] && arr[k].idx !== undefined && ignoredTargetIdxSet.has(arr[k].idx)) {
          changed = true;
          break;
        }
      }
      if (!changed) return arr;
      return arr.filter(tk => !(tk && tk.idx !== undefined && ignoredTargetIdxSet.has(tk.idx)));
    });
    return {
      effAlignment: { ...alignment, wordStates: effWordStates, slotGhosts: effSlotGhosts },
      ignoredWordIdxSet,
      ignoredTargetIdxSet
    };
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

    const { words, bodyLines, targetTokens, missingGaps, allowLeadSkip, allowTrailSkip } = stream;
    const { effAlignment: alignment, ignoredWordIdxSet, ignoredTargetIdxSet } = buildIgnoredFilteredAlignment(stream);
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
          if (gapTokens.length > 0 && gapTokens.every(tk => tk && ignoredTargetIdxSet.has(tk.idx))) continue;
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

    // 3. Caret is on an existing text line `hitLine` — locate exact `cursorSlot` with generous
    //    whitespace-aware edge tolerances so BOTH "Micha| and" and "Micha |and" map cleanly to slot = i+1!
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
        const rightTol = Math.min(3.5, Math.max(2.0, w.w * 0.22));
        const leftTol = Math.min(3.2, Math.max(1.8, w.w * 0.22));
        if (localCursorX >= wRight - rightTol) {
          cursorSlot = i + 1;
          touchedWord = (localCursorX - wRight) <= 2.5;
        } else if (localCursorX > wLeft + leftTol && localCursorX < wRight - rightTol) {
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

    // If caret sits strictly inside an ALREADY MATCHED or IGNORED word (e.g. "emoti|onally"), never paint
    // the following slot's ghost text on top of the right half of that word!
    if (splitWordIdx >= 0 && (alignment.wordStates[splitWordIdx] === 'matched' || ignoredWordIdxSet.has(splitWordIdx))) {
      return null;
    }

    // Virtual cursor-split when caret sits strictly inside a glued word (e.g. "value|Alternatively,")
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
          allowTrailSkip,
          rarePos: stream.rarePos,
          uniqueStrictIdx: stream.uniqueStrictIdx,
          semanticLenient: state.semanticLenient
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

    const nearSp = (stream.spans || []).find(
      sp => sp.slot === cursorSlot || (sp.wordStart >= 0 && cursorSlot >= sp.wordStart && cursorSlot <= sp.wordEnd + 1)
    );
    const debugInfo = {
      lineIdx: hitBodyLineIdx,
      slot: cursorSlot,
      touched: touchedWord ? 1 : 0,
      leftW: cursorSlot > 0 && evalWords[cursorSlot - 1] ? evalWords[cursorSlot - 1].text : '',
      rightW: cursorSlot < evalWords.length && evalWords[cursorSlot] ? evalWords[cursorSlot].text : '',
      nearSpan: nearSp ? `${nearSp.type}(${nearSp.deleteText || ''}->${(nearSp.insertWords || []).slice(0, 3).join(' ')})` : 'none'
    };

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
        activeTypingWordIdx: -1,
        debugInfo
      };
    }

    // If every span touching this cursor slot is ignored by the user, NEVER show ghost/replace text here!
    const spansAtSlot = (stream.spans || []).filter(
      sp =>
        sp.slot === cursorSlot ||
        (sp.wordStart >= 0 && cursorSlot >= sp.wordStart && cursorSlot <= sp.wordEnd + 1) ||
        (ghost.replaceEndWordIdx >= 0 && sp.wordStart >= 0 && ghost.replaceEndWordIdx >= sp.wordStart && ghost.replaceEndWordIdx <= sp.wordEnd)
    );
    if (spansAtSlot.length > 0 && spansAtSlot.every(sp => isSpanIgnored(sp, words))) {
      return null;
    }

    const pageRect = hitLine.rect;

    if (ghost.hasWrongImmediatelyAhead) {
      // Check LEFT-side additive prefix first (e.g. cursor at "|occupied" -> expand green/gray "German-" to the left!)
      const touchingPrefixSpan = (stream.spans || []).find(
        sp => sp.type === 'prefix' && !isSpanIgnored(sp, words) && sp.insertWords.length > 0 && cursorSlot === sp.wordStart
      );
      if (touchingPrefixSpan && words[touchingPrefixSpan.wordStart]) {
        const w = words[touchingPrefixSpan.wordStart];
        const pfxText = touchingPrefixSpan.insertWords.join(' ');
        const repPara = touchingPrefixSpan.insertTokens?.[0]?.paraIdx ?? ghost.ghostParaIdx;
        return {
          mode: 'inline',
          paraIdx: repPara,
          rawLen: pfxText.length,
          ghostTokens: touchingPrefixSpan.insertTokens || [],
          prefixTrim: 0,
          needsLeadingSpace: false,
          caretPos: { left: cRect.left, top: cRect.top, height: cRect.height },
          skipWordIdx: -1,
          activeTypingWordIdx: -1,
          debugInfo,
          expansionReq: {
            key: `cursor-pfx:${touchingPrefixSpan.wordStart}`,
            source: 'cursor',
            kind: 'cursor',
            paraIdx: repPara,
            page: w.fl.page,
            canvasEl: w.fl.canvasEl,
            pageRect: w.fl.rect,
            anchorWordIdx: touchingPrefixSpan.wordStart - 1,
            insertLine: w.fl,
            insertStartX: w.x,
            expandedText: pfxText,
            noLeadingSpace: true,
            noTrailingSpace: Boolean(touchingPrefixSpan.noTrailingSpace),
            highlightFirstWord: true,
            caretLocalX: cRect.left - w.fl.rect.left,
            caretLocalTop: cRect.top - w.fl.rect.top,
            caretLocalH: cRect.height
          }
        };
      }
      // Never expand a whole-word orange replace when cursor touches a surgical chardiff or missing-space split!
      const touchingSurgicalSpan = (stream.spans || []).find(
        sp => (sp.type === 'chardiff' || sp.type === 'space') && !isSpanIgnored(sp, words) && cursorSlot >= sp.wordStart && cursorSlot <= sp.wordEnd + 1
      );
      if (touchingSurgicalSpan) {
        return null;
      }
      const touchingReplaceSpan = (stream.spans || []).find(
        sp => sp.type === 'replace' && !isSpanIgnored(sp, words) && sp.insertWords.length > 0 && cursorSlot >= sp.wordStart && cursorSlot <= sp.wordEnd + 1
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
          debugInfo,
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
        !ignoredWordIdxSet.has(ghost.replaceEndWordIdx) &&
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
          debugInfo,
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

    const isAdditivePrefix = ghost.prefixTrim > 0;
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
      debugInfo,
      expansionReq: {
        key: `cursor:${ghost.ghostParaIdx}:${anchorWordIdx}`,
        source: 'cursor',
        kind: isAdditivePrefix ? 'suffix' : 'cursor',
        isAdditivePrefix,
        paraIdx: ghost.ghostParaIdx,
        page: hitLine.page,
        canvasEl: hitLine.canvasEl,
        pageRect,
        anchorWordIdx,
        insertLine: hitLine,
        insertStartX: caretLocalX + 1.5,
        expandedText: ghost.ghostText,
        noLeadingSpace: ghost.noLeadingSpace,
        highlightFirstWord: !isAdditivePrefix,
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

  function renderCharDiffHtml(wordText, charOps) {
    if (!charOps || !charOps.length) return escapeHtml(wordText);
    let html = '';
    let pos = 0;
    for (const op of charOps) {
      if (op.op === 'ins') {
        if (op.at > pos) html += escapeHtml(wordText.slice(pos, op.at));
        html += `<span class="dm-ex-ins">${escapeHtml(op.text)}</span>`;
        pos = op.at;
      } else if (op.op === 'del') {
        if (op.start > pos) html += escapeHtml(wordText.slice(pos, op.start));
        html += `<span class="dm-ex-del">${escapeHtml(wordText.slice(op.start, op.end))}</span>`;
        pos = op.end;
      } else if (op.op === 'rep') {
        if (op.start > pos) html += escapeHtml(wordText.slice(pos, op.start));
        html += `<span class="dm-ex-rep-old">${escapeHtml(wordText.slice(op.start, op.end))}</span><span class="dm-ex-rep-new">${escapeHtml(op.insText || '')}</span>`;
        pos = op.end;
      }
    }
    if (pos < wordText.length) html += escapeHtml(wordText.slice(pos));
    return html;
  }

  function renderExpandedInlineParaHtml(srcText, tgtText) {
    const srcToks = Engine.tokenizeWords(srcText || '');
    const tgtStream = Engine.buildTargetTokenStream(tgtText || '');
    const words = srcToks.map(t => ({
      text: t.raw,
      strict: t.strict,
      loose: t.loose
    }));
    if (!words.length) {
      return `<div class="dm-ex-para-missing">${escapeHtml(tgtText || '')}</div>`;
    }
    const al = Engine.alignWordStreamAffine(words, tgtStream.targetTokens, {
      semanticLenient: state.semanticLenient,
      allowLeadSkip: false,
      allowTrailSkip: false
    });
    const rawSpans = Engine.getEditSpans(words, al);
    const activeSpans = rawSpans.filter(sp => !isSpanIgnored(sp, words));

    // Index spans by wordStart and insert slot
    const spanByWordStart = new Map();
    const insertsBySlot = new Map();
    for (const sp of activeSpans) {
      if (sp.type === 'insert') {
        if (!insertsBySlot.has(sp.slot)) insertsBySlot.set(sp.slot, []);
        insertsBySlot.get(sp.slot).push(sp);
      } else if (sp.wordStart >= 0) {
        if (!spanByWordStart.has(sp.wordStart)) spanByWordStart.set(sp.wordStart, []);
        spanByWordStart.get(sp.wordStart).push(sp);
      }
    }

    const parts = [];
    const emitSlotInserts = (slot) => {
      const insList = insertsBySlot.get(slot);
      if (!insList) return;
      for (const isp of insList) {
        if (isp.insertWords && isp.insertWords.length) {
          parts.push(`<span class="dm-ex-ins">${escapeHtml(isp.insertWords.join(' '))}</span>`);
        }
      }
    };

    emitSlotInserts(0);
    let i = 0;
    while (i < words.length) {
      const wSpans = spanByWordStart.get(i);
      if (wSpans && wSpans.length) {
        const sp = wSpans[0];
        if (sp.type === 'delete') {
          const delStr = words.slice(sp.wordStart, sp.wordEnd + 1).map(w => w.text).join(' ');
          parts.push(`<span class="dm-ex-del">${escapeHtml(delStr)}</span>`);
          i = sp.wordEnd + 1;
          emitSlotInserts(i);
          continue;
        }
        if (sp.type === 'replace') {
          const oldStr = words.slice(sp.wordStart, sp.wordEnd + 1).map(w => w.text).join(' ');
          const newStr = (sp.insertWords || []).join(' ');
          parts.push(`<span class="dm-ex-rep-old">${escapeHtml(oldStr)}</span> <span class="dm-ex-rep-new">${escapeHtml(newStr)}</span>`);
          i = sp.wordEnd + 1;
          emitSlotInserts(i);
          continue;
        }
        if (sp.type === 'chardiff') {
          parts.push(renderCharDiffHtml(words[i].text, sp.charOps));
          i++;
          emitSlotInserts(i);
          continue;
        }
        if (sp.type === 'suffix') {
          const sfx = sp.insertWords[0] || '';
          const extra = sp.insertWords.slice(1).join(' ');
          const extraHtml = extra ? ` <span class="dm-ex-ins">${escapeHtml(extra)}</span>` : '';
          parts.push(`${escapeHtml(words[i].text)}<span class="dm-ex-ins">${escapeHtml(sfx)}</span>${extraHtml}`);
          i++;
          emitSlotInserts(i);
          continue;
        }
        if (sp.type === 'join' && i + 1 < words.length) {
          // Check if the second word also has a suffix
          const nextSpans = spanByWordStart.get(i + 1);
          const nextSfx = nextSpans && nextSpans.find(s => s.type === 'suffix');
          if (nextSfx) {
            const sfx = nextSfx.insertWords[0] || '';
            const extra = nextSfx.insertWords.slice(1).join(' ');
            const extraHtml = extra ? ` <span class="dm-ex-ins">${escapeHtml(extra)}</span>` : '';
            parts.push(`${escapeHtml(words[i].text)}<span class="dm-ex-ins">-</span>${escapeHtml(words[i + 1].text)}<span class="dm-ex-ins">${escapeHtml(sfx)}</span>${extraHtml}`);
          } else {
            parts.push(`${escapeHtml(words[i].text)}<span class="dm-ex-ins">-</span>${escapeHtml(words[i + 1].text)}`);
          }
          i += 2;
          emitSlotInserts(i);
          continue;
        }
      }
      parts.push(escapeHtml(words[i].text));
      i++;
      emitSlotInserts(i);
    }
    return parts.join(' ');
  }

  /**
   * Render Mode 2 (Expanded — ALL schematic edits fully expanded inline at once, zero jumping!).
   */
  function renderUpdatedView() {
    if (state.viewMode !== 'updated' || !state.targetText) {
      hideUpdatedSheets();
      return;
    }
    if (!state.fullBlueprint) rebuildFullBlueprint();
    if (!state.fullBlueprint) {
      hideUpdatedSheets();
      return;
    }
    syncStageRect();
    const anchor = ensureScrollAnchor();
    const sheet = anchor ? anchor.updatedSheet : $updatedSheet;
    if (anchor) $updatedSheet.classList.remove('visible');
    else if ($scrollUpdatedSheet) $scrollUpdatedSheet.classList.remove('visible');

    // Merge live visible canvas text into matching paragraphs so Expanded updates LIVE as you type!
    const liveTextByParaIdx = new Map();
    const { flatLines } = getLiveFlatLines();
    if (flatLines.length) {
      const stream = Engine.alignVisibleCanvasToBlueprint(flatLines, state.targetText, {
        semanticLenient: state.semanticLenient
      });
      for (const ps of (stream.paraStatuses || [])) {
        if (ps.isCompleteVisible && ps.targetPara) {
          const pWords = [];
          for (let wi = ps.wordStart; wi <= ps.wordEnd && wi < stream.words.length; wi++) {
            if (wi >= 0) pWords.push(stream.words[wi].text);
          }
          if (pWords.length) liveTextByParaIdx.set(ps.targetPara.idx, pWords.join(' '));
        }
      }
    }

    const htmlParts = [
      `<div class="dm-u-banner"><span><strong>Expanded</strong> — all deletions, replacements, and additions shown inline (zero jumping)</span><span>Alt+V for Compact</span></div>`
    ];
    state.fullBlueprint.blocks.forEach((blk, idx) => {
      const liveSrc = liveTextByParaIdx.has(idx) ? liveTextByParaIdx.get(idx) : (blk.srcText || '');
      const bodyHtml = renderExpandedInlineParaHtml(liveSrc, blk.tgtText || '');
      htmlParts.push(`
        <div class="dm-u-para kind-${blk.kind}">
          ${bodyHtml}
        </div>
      `);
    });
    sheet.innerHTML = htmlParts.join('');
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
    if (state.viewMode === 'live' || state.viewMode === 'updated') {
      hideUpdatedSheets();
      renderLiveEdit();
    } else {
      clearLiveLayers();
      $hoverRoot.innerHTML = '';
      if ($rereadPill) $rereadPill.classList.remove('show');
      hideUpdatedSheets();
    }
  }

  function setViewMode() {
    state.viewMode = 'live';
    state.lastActiveViewMode = 'live';
    if (!state.isHidden) requestCanvasSnapshot();
    renderCurrentMode();
  }

  function setHidden(hidden) {
    const nextHidden = Boolean(hidden);
    state.isHidden = nextHidden;
    if ($bar) $bar.classList.toggle('dm-hidden', nextHidden);
    logEvent('toolbar', `hidden=${nextHidden ? 1 : 0}`);
    if (nextHidden) {
      $movesPop.classList.remove('open');
      closeBlueprintModal();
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
      const restoreMode = state.lastActiveViewMode || 'live';
      setViewMode(restoreMode);
      updateCadenceIndicator();
      if (!state.hookAlive) ensureMainHookInjected();
      else requestCanvasSnapshot();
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

  function isBlueprintModalOpen() {
    return Boolean($modalRoot && $modalRoot.childElementCount > 0);
  }

  function closeBlueprintModal() {
    if ($modalRoot) $modalRoot.innerHTML = '';
    try { document.documentElement.removeAttribute('data-docmatica-modal-open'); } catch (_) {}
  }

  function openBlueprintModal() {
    // Immediately clear any active hover expansion so nothing stays popped behind the modal
    const hadHover = Boolean(state.activeHoverKey || (state.activeLayout && state.activeLayout.source === 'hover'));
    state.activeHoverKey = null;
    state.activeHoverKind = null;
    state.hoverAnchorBox = null;
    if (state.hoverEnterTimer) { clearTimeout(state.hoverEnterTimer); state.hoverEnterTimer = null; }
    if (state.hoverLeaveTimer) { clearTimeout(state.hoverLeaveTimer); state.hoverLeaveTimer = null; }
    $hoverRoot.innerHTML = '';
    if (hadHover) {
      stopExpansionAnim();
      state.activeLayout = null;
      state.animKey = null;
      state.animProgress = 0;
      state.animTarget = 0;
      if (state.animCanvasEl && state.animCanvasEl.isConnected) {
        const ctx = state.animCanvasEl.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, state.animCanvasEl.width, state.animCanvasEl.height);
      }
      renderLiveEdit();
    }

    try { document.documentElement.setAttribute('data-docmatica-modal-open', '1'); } catch (_) {}
    $modalRoot.innerHTML = `
      <div class="dm-modal-bg" id="dm-modal-bg">
        <div class="dm-modal">
          <h2>Target blueprint <span style="font-size:11px;font-weight:400;color:#737373;margin-left:4px;">v${VERSION}</span></h2>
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
    const bg = $modalRoot.querySelector('#dm-modal-bg');
    const ta = $modalRoot.querySelector('#dm-modal-ta');
    const applyBtn = $modalRoot.querySelector('#dm-m-apply');

    // Keep all modal pointer/keyboard/clipboard events isolated from Google Docs and our own hover layer
    const stopModalBubble = (e) => { e.stopPropagation(); };
    for (const evt of ['keydown', 'keypress', 'keyup', 'paste', 'copy', 'cut', 'beforeinput', 'input', 'mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'mousemove', 'wheel', 'focusin', 'contextmenu']) {
      bg.addEventListener(evt, stopModalBubble);
    }

    const doApply = async () => {
      const txt = ta.value.trim();
      if (!txt) return;
      const changed = txt !== state.targetText;
      state.targetText = txt;
      state.didAutoRepaint = false;
      if (changed) {
        state.ignoredSigs.clear();
        await Storage.set(STORAGE_KEY_IGNORED, []);
      }
      await Storage.set(STORAGE_KEY_BP, txt);
      closeBlueprintModal();
      rebuildFullBlueprint();
      requestCanvasSnapshot();
      renderCurrentMode();
      showToast('Blueprint updated ✓');
    };

    $modalRoot.querySelector('#dm-m-cancel').addEventListener('click', () => { closeBlueprintModal(); });
    bg.addEventListener('click', (e) => {
      if (e.target.id === 'dm-modal-bg') closeBlueprintModal();
    });
    $modalRoot.querySelector('#dm-m-preset').addEventListener('click', () => {
      if (Defaults?.presets?.[0]) ta.value = Defaults.presets[0].text;
      ta.focus();
    });
    applyBtn.addEventListener('click', doApply);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeBlueprintModal();
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        e.stopPropagation();
        doApply();
      }
    });

    // Focus the textarea immediately (and re-assert after button click settles) so first Cmd+V pastes right in
    const focusTa = () => {
      if (!ta.isConnected) return;
      ta.focus();
    };
    focusTa();
    requestAnimationFrame(focusTa);
    setTimeout(focusTa, 35);
  }

  const $viewSeg = shadow.getElementById('dm-view-seg');
  if ($viewSeg) {
    $viewSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (btn) setViewMode(btn.dataset.v);
    });
  }

  function setSemanticLenient(enabled, persist = true) {
    const next = Boolean(enabled);
    state.semanticLenient = next;
    invalidateStreamCache();
    if ($flexBtn) {
      $flexBtn.classList.toggle('active', next);
      $flexBtn.title = next
        ? 'Semantic leniency ON — allow synonyms like beneficial ≈ better (Alt+L)'
        : 'Semantic leniency OFF — exact word matching (Alt+L)';
    }
    if (persist) {
      Storage.set(STORAGE_KEY_SEMANTIC, next);
    }
    logEvent('toolbar', `flex=${next ? 1 : 0}`);
    rebuildFullBlueprint();
    if (!state.isHidden) renderCurrentMode();
  }

  $paceBtn.addEventListener('mousedown', (e) => { e.preventDefault(); });
  $paceBtn.addEventListener('click', () => {
    setPaceEnabled(!state.pace.enabled);
    logEvent('toolbar', `pace=${state.pace.enabled ? 1 : 0}`);
    showToast(state.pace.enabled ? 'Reflective pacing on (Revision)' : 'Reflective pacing off');
  });
  $flexBtn.addEventListener('mousedown', (e) => { e.preventDefault(); });
  $flexBtn.addEventListener('click', () => {
    setSemanticLenient(!state.semanticLenient);
    showToast(state.semanticLenient ? 'Semantic leniency on (Flex)' : 'Exact wording mode');
  });
  $logsBtn.addEventListener('mousedown', (e) => { e.preventDefault(); });
  $logsBtn.addEventListener('click', () => {
    state.logs.enabled = !state.logs.enabled;
    if (state.logs.enabled) {
      if (!state.logs.startTs) state.logs.startTs = Date.now();
      logEvent('session_start', `v${VERSION} mode=${state.viewMode} flex=${state.semanticLenient ? 1 : 0} pace=${state.pace.enabled ? 1 : 0} pages=${state.pages.length}`);
      showToast('Activity logging ON — click Copy anytime');
    } else {
      showToast(`Logging paused (${state.logs.entries.length} events kept)`);
    }
    updateLogsButtonUi();
  });
  $logsCopyBtn.addEventListener('mousedown', (e) => { e.preventDefault(); });
  $logsCopyBtn.addEventListener('click', async () => {
    const txt = buildAgentLogText();
    try {
      await navigator.clipboard.writeText(txt);
      showToast(`Copied ${state.logs.entries.length} log events ✓`);
    } catch (_) {
      showToast('Copy failed — check clipboard permissions');
    }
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
  }, 1500);
  $movesBtn.addEventListener('click', () => {
    $movesPop.classList.toggle('open');
    logEvent('toolbar', 'moves_toggle');
  });
  shadow.getElementById('dm-bp-btn').addEventListener('click', () => {
    logEvent('toolbar', 'blueprint_open');
    openBlueprintModal();
  });
  $hideBtn.addEventListener('click', () => setHidden(true));

  window.addEventListener('keydown', (e) => {
    if (state.isHidden || isBlueprintModalOpen()) return;
    if (!e.altKey && !e.ctrlKey && !e.metaKey) {
      state.lastKeystrokeTs = Date.now();
      // Immediately yield hover to cursor on any typing/navigation key so resting mouse never causes jitter
      if (state.activeHoverKey || state.hoverEnterTimer || state.hoverLeaveTimer) {
        state.activeHoverKey = null;
        state.activeHoverKind = null;
        state.hoverAnchorBox = null;
        if (state.hoverEnterTimer) { clearTimeout(state.hoverEnterTimer); state.hoverEnterTimer = null; }
        if (state.hoverLeaveTimer) { clearTimeout(state.hoverLeaveTimer); state.hoverLeaveTimer = null; }
      }
      recordTypingKeystroke(e);
      if (state.logs.enabled && (e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Enter' || e.key === ' ' || e.key.startsWith('Arrow'))) {
        logEvent('key', e.key === ' ' ? 'Space' : e.key);
      }
    }
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    if (k === 'p') {
      setPaceEnabled(!state.pace.enabled);
      showToast(state.pace.enabled ? 'Reflective pacing on (Revision)' : 'Reflective pacing off');
      e.preventDefault();
    } else if (k === 'l') {
      setSemanticLenient(!state.semanticLenient);
      showToast(state.semanticLenient ? 'Semantic leniency on (Flex)' : 'Exact wording mode');
      e.preventDefault();
    } else if (e.code === 'Space' || k === ' ') {
      if (skipActivePaceBeat()) e.preventDefault();
    }
  });

  // Passive mouse hover tracking for smooth in-canvas reflow expansion
  let hoverRaf = null;
  document.addEventListener('mousemove', (e) => {
    if (state.isHidden || state.viewMode !== 'live' || state.isMouseDown || isBlueprintModalOpen()) return;
    const movedEnough =
      Math.abs(e.clientX - state.lastMouse.x) > 1.5 ||
      Math.abs(e.clientY - state.lastMouse.y) > 1.5;
    state.lastMouse.x = e.clientX;
    state.lastMouse.y = e.clientY;
    if (!movedEnough) return;
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = null;
      handleMouseHover();
    });
  }, { passive: true });
  document.addEventListener('mousedown', () => {
    if (state.isHidden || isBlueprintModalOpen()) return;
    state.isMouseDown = true;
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
    }
  }, true);
  document.addEventListener('mouseup', () => {
    if (!state.isMouseDown) return;
    state.isMouseDown = false;
    if (!state.isHidden && !isBlueprintModalOpen()) setTimeout(scheduleRender, 20);
  }, true);
  let selChangeTimer = null;
  document.addEventListener('selectionchange', () => {
    if (state.isHidden || isBlueprintModalOpen() || (state.viewMode !== 'live' && state.viewMode !== 'updated') || state.isMouseDown) return;
    if (selChangeTimer) clearTimeout(selChangeTimer);
    selChangeTimer = setTimeout(() => {
      selChangeTimer = null;
      if (!state.isHidden && !state.isMouseDown && !isBlueprintModalOpen()) scheduleRender();
    }, 45);
  });

  let cursorRaf = null;
  let cursorOnlyTimer = null;
  function scheduleRender() {
    if (state.isHidden) return;
    if (cursorOnlyTimer) { clearTimeout(cursorOnlyTimer); cursorOnlyTimer = null; }
    if (cursorRaf) return;
    cursorRaf = requestAnimationFrame(() => {
      cursorRaf = null;
      renderCurrentMode();
    });
  }
  function scheduleCursorMoveRender(delayMs = 28) {
    if (state.isHidden) return;
    if (cursorOnlyTimer) clearTimeout(cursorOnlyTimer);
    cursorOnlyTimer = setTimeout(() => {
      cursorOnlyTimer = null;
      scheduleRender();
    }, delayMs);
  }
  document.addEventListener('keyup', (e) => {
    if (state.isHidden || isBlueprintModalOpen()) return;
    if (e.key && e.key.startsWith('Arrow')) scheduleCursorMoveRender(12);
    else scheduleCursorMoveRender(55);
  }, true);

  let observedCaretEl = null;
  let observedCursorWrapper = null;
  let caretObserver = null;
  let lastObservedCaretPosKey = '';
  function onCaretMutation() {
    if (state.isHidden || (state.viewMode !== 'live' && state.viewMode !== 'updated') || state.isMouseDown) return;
    const el = observedCaretEl || document.querySelector('#kix-current-user-cursor-caret.kix-cursor-caret') || document.querySelector('.kix-cursor-caret');
    if (!el) return;
    const r = el.getBoundingClientRect();
    const posKey = `${Math.round(r.left)}:${Math.round(r.top)}:${Math.round(r.height)}`;
    if (posKey === lastObservedCaretPosKey) return;
    lastObservedCaretPosKey = posKey;
    // During active typing, wait ~48ms so Google Docs' fillText snapshot arrives first — prevents 1-frame jump!
    if (Date.now() - state.lastKeystrokeTs < 95) {
      scheduleCursorMoveRender(48);
    } else {
      scheduleRender();
    }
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
  setInterval(bindCaretObserver, 2500);

  window.addEventListener('resize', () => {
    lastRenderedLayoutSig = '';
    if (!state.isHidden) scheduleRender();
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
    if (state.viewMode === 'live' || state.viewMode === 'updated') {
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
  setInterval(bindEditorScroll, 2500);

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

    // Merge incremental unchanged pages with existing lines
    const prevByUid = new Map();
    for (const p of state.pages) prevByUid.set(p.uid, p);
    const incoming = data.pages || [];
    state.pages = incoming.map(p => {
      if (p && p.unchanged) {
        const prev = prevByUid.get(p.uid);
        return prev ? { ...p, unchanged: false, lines: prev.lines } : { ...p, unchanged: false, lines: [] };
      }
      return p;
    });

    if (data.modelText && !state.modelText) {
      state.modelText = data.modelText;
      if (!state.isHidden) rebuildFullBlueprint();
    } else if (!state.fullBlueprint && !state.isHidden) {
      rebuildFullBlueprint();
    }
    // Zero main-thread work while hidden OR while dragging a blue text selection!
    if (!state.isHidden && !state.isMouseDown) {
      scheduleRender();
    }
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
          setHidden(!state.isHidden);
          sendResponse({ visible: !state.isHidden });
        } else if (msg.type === 'DOCMATICA_LOAD_PRESET') {
          const preset = Defaults?.presets?.[0];
          if (preset) {
            state.targetText = preset.text;
            state.didAutoRepaint = false;
            state.ignoredSigs.clear();
            Storage.set(STORAGE_KEY_IGNORED, []);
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
          state.ignoredSigs.clear();
          Storage.set(STORAGE_KEY_IGNORED, []);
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
    const [savedBp, savedPace, savedSemantic, savedIgnored] = await Promise.all([
      Storage.get(STORAGE_KEY_BP),
      Storage.get(STORAGE_KEY_PACE),
      Storage.get(STORAGE_KEY_SEMANTIC),
      Storage.get(STORAGE_KEY_IGNORED)
    ]);
    if (savedBp) state.targetText = savedBp;
    if (Array.isArray(savedIgnored)) state.ignoredSigs = new Set(savedIgnored);
    if (typeof savedSemantic === 'boolean') {
      setSemanticLenient(savedSemantic, false);
    }
    if (typeof savedPace === 'boolean') {
      setPaceEnabled(savedPace, false);
    } else {
      updateCadenceIndicator();
    }
    // Always start hidden/off on doc page loads — open via Google Docs Tools -> Diagram!
    setHidden(true);

    const hasLiveLines = () => state.pages.some(p => p.lines && p.lines.length > 0);
    requestCanvasSnapshot();
    if (!state.hookAlive) {
      ensureMainHookInjected();
    }
    setTimeout(requestCanvasSnapshot, 450);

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
    }, 800);
    setTimeout(() => clearInterval(bootPoll), 25000);
    window.addEventListener('focus', () => { if (!state.isHidden && !hasLiveLines()) requestCanvasSnapshot(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.isHidden && !hasLiveLines()) requestCanvasSnapshot(); });
  })();
})();
