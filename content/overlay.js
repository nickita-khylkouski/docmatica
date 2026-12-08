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
    fullBlueprint: null,
    liveParaOverrides: new Map(),
    hoverTargets: [],       // passive hover hitboxes [{ left, top, right, bottom, kind, title, body }]
    visibleEdits: [],       // ordered visible edit spots for Next Edit compass
    lastGhost: null,        // { paraIdx, textLen, x, y } for completion ✓ pulse
    lastMouse: { x: -9999, y: -9999 },
    isMouseDown: false
  };

  const host = document.createElement('div');
  host.id = 'docmatica-shadow-host';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  const CSS = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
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

    /* Calm, unbroken pixel-locked red strikethrough directly over wrong words */
    .dm-del-box {
      position: fixed;
      background: rgba(239, 68, 68, 0.13);
      border-bottom: 1.5px solid rgba(220, 38, 38, 0.62);
      border-radius: 2.5px;
      pointer-events: none;
      z-index: 2;
    }
    .dm-del-box::after {
      content: '';
      position: absolute;
      left: 0;
      right: 0;
      top: 52%;
      height: 1.4px;
      background: rgba(220, 38, 38, 0.65);
    }

    /* Sleek pure-insertion tick (ONLY where no red text exists!) */
    .dm-ins-tick {
      position: fixed;
      width: 2px;
      background: rgba(2, 132, 199, 0.85);
      border-radius: 2px;
      pointer-events: none;
      z-index: 3;
    }
    .dm-ins-tick::before {
      content: '+';
      position: absolute;
      top: -10px;
      left: -5.5px;
      width: 13px;
      height: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif;
      font-size: 10px;
      font-weight: 800;
      line-height: 1;
      color: #ffffff;
      background: #0284c7;
      border-radius: 999px;
      box-shadow: 0 1px 4px rgba(2, 132, 199, 0.35);
    }

    /* Optional miniature cyan tags above edits when 👻 Tags is ON */
    .dm-interline {
      position: fixed;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif;
      font-size: 10px;
      font-weight: 700;
      line-height: 1.15;
      color: #0369a1;
      background: rgba(240, 249, 255, 0.96);
      border: 1px solid rgba(56, 189, 248, 0.55);
      border-radius: 4px;
      padding: 1px 5px;
      white-space: nowrap;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      pointer-events: none;
      z-index: 4;
    }

    /* Non-blocking preview card (grows upward via translateY(-100%) so it NEVER covers red text below!) */
    .dm-preview-card {
      position: fixed;
      transform: translateY(-100%);
      font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif;
      font-size: 11px;
      line-height: 1.35;
      color: #0c4a6e;
      background: rgba(248, 252, 255, 0.98);
      border: 1px solid rgba(56, 189, 248, 0.65);
      box-shadow: 0 6px 18px rgba(15, 23, 42, 0.14);
      border-radius: 8px;
      padding: 4px 9px;
      max-width: 440px;
      pointer-events: none;
      z-index: 25;
      backdrop-filter: blur(6px);
    }
    .dm-preview-card .dm-pc-tag {
      font-size: 9.5px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      margin-right: 6px;
      padding: 1px 5px;
      border-radius: 4px;
    }
    .dm-preview-card .dm-pc-tag.replace { background: rgba(14,165,233,0.14); color: #0284c7; }
    .dm-preview-card .dm-pc-tag.insert  { background: rgba(16,185,129,0.14); color: #059669; }
    .dm-preview-card .dm-pc-tag.delete  { background: rgba(239,68,68,0.14); color: #dc2626; }

    /* === INLINE SCHEMATIC GHOST TEXT RIGHT AT BLINKING CURSOR === */
    .dm-ghost-line {
      position: fixed;
      background: #ffffff;
      color: rgba(2, 132, 199, 0.56);
      white-space: pre;
      pointer-events: none;
      z-index: 22;
      overflow: hidden;
      padding-top: 0;
    }
    .dm-ghost-line.dm-ghost-cont {
      background: rgba(255, 255, 255, 0.96);
      border-left: 2px solid rgba(14, 165, 233, 0.45);
      border-radius: 0 4px 4px 0;
      padding-left: 5px;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.07);
    }
    .dm-ghost-line .dm-g-next {
      color: rgba(2, 132, 199, 0.92);
      text-decoration: underline;
      text-decoration-style: dotted;
      text-decoration-color: rgba(14, 165, 233, 0.72);
      text-underline-offset: 2px;
    }

    /* Completion ✓ sparkle pulse */
    @keyframes dmPopUp {
      0%   { opacity: 0; transform: translateY(4px) scale(0.82); }
      22%  { opacity: 1; transform: translateY(-4px) scale(1.04); }
      75%  { opacity: 1; transform: translateY(-9px) scale(1); }
      100% { opacity: 0; transform: translateY(-16px) scale(0.95); }
    }
    .dm-done-pop {
      position: fixed;
      background: #10b981;
      color: #ffffff;
      font-size: 10.5px;
      font-weight: 800;
      padding: 2px 7px;
      border-radius: 999px;
      box-shadow: 0 4px 12px rgba(16, 185, 129, 0.42);
      pointer-events: none;
      animation: dmPopUp 680ms ease-out forwards;
    }

    /* Focus ring when jumping via ↓ Next Edit (Alt+N) */
    @keyframes dmFocusPulse {
      0%   { opacity: 0.95; transform: scale(0.97); }
      60%  { opacity: 0.85; transform: scale(1.03); }
      100% { opacity: 0; transform: scale(1.07); }
    }
    .dm-focus-ring {
      position: fixed;
      border: 2px solid #0ea5e9;
      background: rgba(14, 165, 233, 0.10);
      border-radius: 5px;
      box-shadow: 0 0 14px rgba(14, 165, 233, 0.42);
      pointer-events: none;
      animation: dmFocusPulse 900ms ease-out forwards;
    }

    /* Left-margin paragraph progress badge */
    .dm-p-badge {
      position: fixed;
      font-size: 9.5px;
      font-weight: 800;
      padding: 1.5px 6px;
      border-radius: 99px;
      white-space: nowrap;
      pointer-events: auto;
      cursor: pointer;
      user-select: none;
      z-index: 6;
    }
    .dm-p-badge.ok { color: #059669; background: rgba(16,185,129,0.12); border: 1px solid rgba(16,185,129,0.35); }
    .dm-p-badge.wip { color: #0284c7; background: rgba(240,249,255,0.96); border: 1px solid rgba(14,165,233,0.4); }
    .dm-p-badge.wip:hover { background: #e0f2fe; }
    .dm-p-badge.del { color: #dc2626; background: rgba(254,242,242,0.96); border: 1px solid rgba(239,68,68,0.45); }

    /* === MODE 2: 100% OPAQUE CLEAN UPDATED VIEW === */
    #dm-updated-sheet {
      position: absolute;
      width: 816px;
      min-height: 1056px;
      padding: 64px 96px 96px;
      background: #ffffff;
      box-shadow: 0 2px 14px rgba(15, 23, 42, 0.16);
      pointer-events: none;
      font-family: Arial, -apple-system, BlinkMacSystemFont, sans-serif;
      font-size: 15px;
      line-height: 1.95;
      color: #111827;
      display: none;
    }
    #dm-updated-sheet.visible { display: block; }
    .dm-u-banner {
      font-size: 11px;
      font-weight: 700;
      color: #0369a1;
      background: #f0f9ff;
      border: 1px solid #bae6fd;
      border-radius: 8px;
      padding: 6px 12px;
      margin-bottom: 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 14px;
    }
    .dm-u-para { position: relative; margin-bottom: 14px; }
    .dm-u-para.kind-body { text-indent: 48px; }
    .dm-u-para.kind-meta { text-align: center; }
    .dm-u-para.kind-source { font-size: 13.5px; line-height: 1.55; margin-bottom: 7px; padding-left: 24px; text-indent: -24px; }
    .dm-u-tag {
      position: absolute; left: -78px; top: 4px; text-indent: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif;
      font-size: 9.5px; font-weight: 800; padding: 1.5px 6px; border-radius: 99px;
      pointer-events: auto; cursor: pointer;
    }
    .dm-u-tag.ok { color: #059669; background: rgba(16,185,129,0.12); border: 1px solid rgba(16,185,129,0.35); }
    .dm-u-tag.wip { color: #0284c7; background: rgba(14,165,233,0.10); border: 1px solid rgba(14,165,233,0.35); }
    .dm-u-tag.move { color: #7c3aed; background: rgba(139,92,246,0.14); border: 1px solid rgba(139,92,246,0.45); }
    .dm-w-matched { color: #111827; }
    .dm-w-ghost {
      color: #0369a1; background: rgba(14, 165, 233, 0.10);
      border-bottom: 1.5px solid rgba(56, 189, 248, 0.55);
      border-radius: 2px; padding: 0 2px;
    }

    /* === COMPACT TOP FLOATING BAR === */
    #dm-bar {
      position: fixed; top: 10px; left: 50%; transform: translateX(-50%);
      display: flex; align-items: center; gap: 7px; padding: 5px 10px;
      background: rgba(11, 17, 32, 0.94); color: #f1f5f9;
      border: 1px solid rgba(56, 189, 248, 0.42); border-radius: 999px;
      box-shadow: 0 10px 28px rgba(2, 6, 23, 0.42); backdrop-filter: blur(12px);
      pointer-events: auto; z-index: 30; user-select: none;
    }
    .dm-cube {
      width: 16px; height: 16px; border-radius: 4px;
      background: linear-gradient(135deg, #06b6d4 0%, #10b981 55%, #8b5cf6 100%);
      border: 1px solid rgba(255,255,255,0.45); flex-shrink: 0;
    }
    .dm-seg {
      display: flex; background: rgba(15, 23, 42, 0.95);
      border: 1px solid rgba(148, 163, 184, 0.25); border-radius: 999px; padding: 2px; gap: 2px;
    }
    .dm-seg button {
      border: none; background: transparent; color: #94a3b8;
      font-size: 11px; font-weight: 700; padding: 4px 10px; border-radius: 999px; cursor: pointer; white-space: nowrap;
    }
    .dm-seg button.on { background: linear-gradient(135deg, #0284c7, #4f46e5); color: #ffffff; }
    .dm-seg button:hover:not(.on) { color: #e2e8f0; }

    .dm-meter { display: flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 700; }
    .dm-meter-track { width: 50px; height: 6px; background: #1e293b; border-radius: 99px; overflow: hidden; }
    .dm-meter-fill { height: 100%; background: linear-gradient(90deg, #06b6d4, #10b981); border-radius: 99px; transition: width 180ms ease; }
    .dm-pct { color: #34d399; white-space: nowrap; }

    .dm-pill-btn {
      background: rgba(30, 41, 59, 0.9); border: 1px solid rgba(148, 163, 184, 0.28);
      color: #e2e8f0; font-size: 11px; font-weight: 700; padding: 4px 8px;
      border-radius: 999px; cursor: pointer; white-space: nowrap;
    }
    .dm-pill-btn:hover { background: rgba(51, 65, 85, 0.95); }
    .dm-pill-btn.active { border-color: #38bdf8; color: #38bdf8; background: rgba(14,165,233,0.16); }
    .dm-pill-btn.next-btn { border-color: rgba(56,189,248,0.55); color: #7dd3fc; background: rgba(2,132,199,0.2); }
    .dm-pill-btn.next-btn:hover { background: rgba(2,132,199,0.34); color: #ffffff; }
    .dm-pill-btn.move-btn { border-color: rgba(139,92,246,0.55); color: #c4b5fd; background: rgba(139,92,246,0.16); }

    #dm-moves-pop {
      position: fixed; top: 52px; left: 50%; transform: translateX(-50%);
      width: 440px; max-width: 92vw; background: rgba(11, 17, 32, 0.96); color: #f1f5f9;
      border: 1px solid rgba(139, 92, 246, 0.55); border-radius: 11px; padding: 12px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55); pointer-events: auto; z-index: 36; display: none;
    }
    #dm-moves-pop.open { display: block; }
    .dm-move-card {
      background: rgba(15, 23, 42, 0.85); border: 1px solid rgba(139, 92, 246, 0.35);
      border-radius: 8px; padding: 8px 10px; margin-top: 8px; font-size: 11.5px;
    }
    .dm-modal-bg {
      position: fixed; inset: 0; background: rgba(2,6,23,0.72);
      display: flex; align-items: center; justify-content: center;
      pointer-events: auto; z-index: 50; backdrop-filter: blur(4px);
    }
    .dm-modal {
      width: 560px; max-width: 92vw; background: #0f172a;
      border: 1px solid rgba(56,189,248,0.45); border-radius: 12px; padding: 16px; color: #f1f5f9;
    }
    .dm-modal h2 { font-size: 15px; font-weight: 800; color: #38bdf8; margin-bottom: 6px; }
    .dm-modal p { font-size: 12px; color: #94a3b8; margin-bottom: 10px; }
    .dm-modal textarea {
      width: 100%; height: 240px; background: #090e1a; color: #f8fafc;
      border: 1px solid rgba(148,163,184,0.28); border-radius: 8px; padding: 10px;
      font-size: 12px; line-height: 1.45; margin-bottom: 10px; resize: vertical;
    }
    .dm-modal-btns { display: flex; justify-content: flex-end; gap: 8px; }
    .dm-btn {
      padding: 5px 10px; border-radius: 7px; border: 1px solid rgba(148,163,184,0.28);
      background: #1e293b; color: #f8fafc; font-size: 11px; font-weight: 700; cursor: pointer;
    }
    .dm-btn.primary { background: linear-gradient(135deg, #0284c7, #4f46e5); border-color: transparent; }

    #dm-toast {
      position: fixed; top: 56px; left: 50%; transform: translateX(-50%);
      background: rgba(15,23,42,0.95); color: #34d399; border: 1px solid rgba(52,211,153,0.5);
      padding: 5px 13px; border-radius: 999px; font-size: 11px; font-weight: 700;
      opacity: 0; transition: opacity 160ms ease; pointer-events: none; z-index: 60;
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
      <div class="dm-cube"></div>
      <div class="dm-seg" id="dm-view-seg">
        <button data-v="live" class="on" title="Live pixel-locked schematic right on your real Google Doc (Alt+V)">🎯 Live Edit</button>
        <button data-v="updated" title="Clean opaque preview of the finished document (Alt+V)">✨ Updated View</button>
        <button data-v="real" title="Hide overlay cleanly (Alt+V)">👁 Real</button>
      </div>
      <div class="dm-meter">
        <div class="dm-meter-track"><div class="dm-meter-fill" id="dm-fill" style="width:0%"></div></div>
        <span class="dm-pct" id="dm-pct">0% Built</span>
      </div>
      <button class="dm-pill-btn next-btn" id="dm-next-btn" title="Jump to next unfinished edit (Alt+N)">↓ Next</button>
      <button class="dm-pill-btn" id="dm-hints-btn" title="Show miniature cyan hints above every edit">👻 Tags</button>
      <button class="dm-pill-btn move-btn" id="dm-moves-btn" style="display:none">✂ Moves</button>
      <button class="dm-pill-btn" id="dm-bp-btn">📄 Blueprint</button>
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
  const measureCtx = document.createElement('canvas').getContext('2d');

  function showToast(msg) {
    $toast.textContent = msg;
    $toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => $toast.classList.remove('show'), 1600);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function spawnDonePulse(x, y) {
    const el = document.createElement('div');
    el.className = 'dm-done-pop';
    el.textContent = '✓ Placed';
    el.style.left = `${Math.max(12, x - 18)}px`;
    el.style.top = `${Math.max(52, y - 22)}px`;
    $fxLayer.appendChild(el);
    setTimeout(() => el.remove(), 720);
  }

  function spawnFocusRing(left, top, width, height) {
    const el = document.createElement('div');
    el.className = 'dm-focus-ring';
    el.style.left = `${left - 5}px`;
    el.style.top = `${top - 4}px`;
    el.style.width = `${Math.max(18, width + 10)}px`;
    el.style.height = `${Math.max(18, height + 8)}px`;
    $fxLayer.appendChild(el);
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

    const firstCanvas = document.querySelector('canvas.kix-canvas-tile-content');
    if (firstCanvas && editor) {
      const cRect = firstCanvas.getBoundingClientRect();
      $updatedSheet.style.left = `${cRect.left - edRect.left}px`;
      $updatedSheet.style.width = `${cRect.width}px`;
      $updatedSheet.style.top = `${14 - editor.scrollTop}px`;
    } else if (editor) {
      $updatedSheet.style.left = `${Math.max(16, (edRect.width - 816) / 2)}px`;
      $updatedSheet.style.top = `${14 - editor.scrollTop}px`;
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

  function renderHoverCard() {
    // Pure Litematica schematic mode: no floating popup bubbles over your document.
    $hoverRoot.innerHTML = '';
  }

  /**
   * Render Mode 1 (Clean, Zero-Clutter Live Edit + Baseline-Locked Inline Schematic Ghost).
   */
  function renderLiveEdit() {
    state.hoverTargets = [];
    state.visibleEdits = [];
    if (state.viewMode !== 'live' || !state.targetText) {
      $liveLayer.innerHTML = '';
      $hoverRoot.innerHTML = '';
      return;
    }

    const edRect = syncStageRect();
    const { flatLines, validPages } = getLiveFlatLines();
    if (!flatLines.length) {
      $liveLayer.innerHTML = '';
      return;
    }

    const frag = document.createDocumentFragment();

    const { alignedParas } = Engine.alignVisibleCanvasToBlueprint(flatLines, state.targetText);
    const firstPageRect = validPages[0]?.rect;
    const marginLeft = firstPageRect ? Math.max(8, firstPageRect.left + 12) : 14;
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

    // 1. Compute active inline cursor ghost FIRST so nothing peeks out from underneath it!
    const ghostPlan = computeCursorGhost(alignedParas, edRect);
    const ghostRects = ghostPlan?.mode === 'inline' ? ghostPlan.lines.map(gl => gl.rect) : [];

    // Trigger subtle green `✓ Placed` pulse when user finishes typing a ghost phrase!
    if (ghostPlan && ghostPlan.paraIdx !== undefined) {
      const curLen = ghostPlan.mode === 'inline' ? ghostPlan.rawLen : 0;
      if (
        state.lastGhost &&
        state.lastGhost.paraIdx === ghostPlan.paraIdx &&
        state.lastGhost.rawLen > 0 &&
        curLen === 0 &&
        ghostPlan.mode === 'complete'
      ) {
        spawnDonePulse(ghostPlan.x, ghostPlan.y);
      }
      state.lastGhost = { paraIdx: ghostPlan.paraIdx, rawLen: curLen };
    }

    function overlapsGhost(left, top, width, height) {
      const right = left + width;
      const bottom = top + height;
      return ghostRects.some(gr =>
        left < gr.right + 2 && right > gr.left - 2 && top < gr.bottom + 2 && bottom > gr.top - 5
      );
    }

    const placedTags = [];
    function canPlaceTag(left, top, width) {
      return !placedTags.some(b =>
        Math.abs(b.top - top) < 14 && left < b.left + b.width + 6 && left + width + 6 > b.left
      );
    }

    let visibleEditCount = 0;

    // 2. Render clean coalesced edit spans (red strikethroughs + pure-insertion cyan `+` ticks ONLY!)
    for (const ap of alignedParas) {
      const { canvasPara, targetPara, alignment, isDeleteBlock } = ap;
      const words = canvasPara.words;
      const { slotGhosts, stats } = alignment;

      // Left-margin paragraph progress badge
      const firstVisLine = canvasPara.lines.find(fl => fl.screenBottom > edRect.top && fl.screenTop < edRect.bottom);
      if (firstVisLine) {
        const isDone = !isDeleteBlock && stats.wrong === 0 && stats.missing === 0;
        const pctBlk = stats.totalTarget > 0 ? Math.round((stats.matched / stats.totalTarget) * 100) : 0;
        const badge = document.createElement('div');
        badge.className = `dm-p-badge ${isDeleteBlock ? 'del' : isDone ? 'ok' : 'wip'}`;
        badge.textContent = isDeleteBlock ? '− Del' : isDone ? '✓' : `${pctBlk}%`;
        badge.title = targetPara ? `${targetPara.label} (${pctBlk}% matched) — click to copy updated paragraph` : 'Remove this block';
        badge.style.left = `${marginLeft}px`;
        badge.style.top = `${firstVisLine.screenTop}px`;
        if (targetPara) {
          badge.addEventListener('click', () => {
            navigator.clipboard?.writeText(targetPara.text);
            showToast(`Copied updated ${targetPara.label} ✓`);
          });
        }
        frag.appendChild(badge);
      }

      const isTypingPrefix = (idx) => {
        const g = slotGhosts[idx + 1];
        if (!g || !g.length) return false;
        const t = Engine.normalizeQuotes(words[idx].text).trim();
        const e = Engine.normalizeQuotes(g[0]).trim();
        return t.length > 0 && e.startsWith(t) && t.length < e.length;
      };

      const spans = Engine.getEditSpans(canvasPara, alignment);
      for (const sp of spans) {
        if (sp.type === 'replace' || sp.type === 'delete') {
          visibleEditCount++;
          // Group words of this span by canvas line (skipping active typing prefix or virtually-split cursor word!)
          const isSkippedCursorWord = (idx) =>
            ghostPlan &&
            ghostPlan.skipWord &&
            targetPara &&
            ghostPlan.skipWord.paraIdx === targetPara.idx &&
            ghostPlan.skipWord.wordIdx === idx;
          let wi = sp.wordStart;
          let firstBoxForSpan = null;
          while (wi <= sp.wordEnd) {
            if (isTypingPrefix(wi) || isSkippedCursorWord(wi)) { wi++; continue; }
            const startW = words[wi];
            let endW = startW;
            wi++;
            while (wi <= sp.wordEnd && !isTypingPrefix(wi) && !isSkippedCursorWord(wi) && words[wi].fl === startW.fl) {
              endW = words[wi];
              wi++;
            }
            const rect = startW.fl.rect;
            const uniformH = Math.max(15, Math.round((startW.fl.line.fontSize || 15) * 1.18));
            const top = rect.top + startW.fl.line.baseY - Math.round((startW.fl.line.fontSize || 15) * 0.92);
            const bottom = top + uniformH;
            if (bottom <= edRect.top || top >= edRect.bottom) continue;

            const left = rect.left + startW.x - 1;
            const right = rect.left + endW.x + endW.w + 1;
            const wBox = Math.max(4, right - left);
            const hBox = Math.max(12, bottom - top);
            if (overlapsGhost(left, top, wBox, hBox)) continue;

            const box = document.createElement('div');
            box.className = 'dm-del-box';
            box.style.left = `${left}px`;
            box.style.top = `${top}px`;
            box.style.width = `${wBox}px`;
            box.style.height = `${hBox}px`;
            frag.appendChild(box);

            if (!firstBoxForSpan) {
              firstBoxForSpan = { left, top, width: wBox, height: hBox };
              state.visibleEdits.push({ left, top, width: wBox, height: hBox, kind: sp.type });
            }

            state.hoverTargets.push({
              left, top, right: left + wBox, bottom: top + hBox,
              kind: sp.type,
              deleteText: sp.deleteText,
              previewText: formatPreviewSnippet(sp.insertWords, 18)
            });

            if (state.showAllTags && sp.insertWords.length > 0 && firstBoxForSpan.left === left && firstBoxForSpan.top === top) {
              const labelTxt = formatPreviewSnippet(sp.insertWords, 5);
              const estW = Math.min(240, labelTxt.length * 6.2 + 12);
              const hLeft = Math.max(edRect.left + 8, Math.min(pageRight - estW, left));
              const hTop = top - 15;
              if (hTop > edRect.top + 2 && canPlaceTag(hLeft, hTop, estW) && !overlapsGhost(hLeft, hTop, estW, 14)) {
                placedTags.push({ left: hLeft, top: hTop, width: estW });
                const tag = document.createElement('div');
                tag.className = 'dm-interline';
                tag.textContent = labelTxt;
                tag.style.left = `${hLeft}px`;
                tag.style.top = `${hTop}px`;
                frag.appendChild(tag);
              }
            }
          }
        } else if (sp.type === 'insert') {
          visibleEditCount++;
          const slot = sp.slot;
          let cx = 0, cTop = 0, cH = 16;
          if (slot > 0 && words[slot - 1]) {
            const prevW = words[slot - 1];
            cx = prevW.fl.rect.left + prevW.x + prevW.w + 1.5;
            cTop = prevW.fl.rect.top + prevW.y - 1;
            cH = prevW.h + 2;
          } else if (words.length > 0) {
            const nextW = words[0];
            cx = nextW.fl.rect.left + nextW.x - 3;
            cTop = nextW.fl.rect.top + nextW.y - 1;
            cH = nextW.h + 2;
          } else continue;

          if (cTop + cH <= edRect.top || cTop >= edRect.bottom) continue;
          if (overlapsGhost(cx - 5, cTop - 10, 12, cH + 12)) continue;
          if (
            ghostPlan?.mode === 'inline' &&
            ghostPlan.caretPos &&
            Math.abs(cx - ghostPlan.caretPos.left) < 14 &&
            Math.abs(cTop - ghostPlan.caretPos.top) < 18
          ) continue;

          const tick = document.createElement('div');
          tick.className = 'dm-ins-tick';
          tick.style.left = `${cx}px`;
          tick.style.top = `${cTop}px`;
          tick.style.height = `${Math.max(13, cH)}px`;
          frag.appendChild(tick);

          state.visibleEdits.push({ left: cx - 5, top: cTop, width: 12, height: cH, kind: 'insert' });
          state.hoverTargets.push({
            left: cx - 8, top: cTop - 10, right: cx + 8, bottom: cTop + cH + 2,
            kind: 'insert',
            deleteText: '',
            previewText: formatPreviewSnippet(sp.insertWords, 18)
          });

          if (state.showAllTags) {
            const labelTxt = formatPreviewSnippet(sp.insertWords, 5);
            const estW = Math.min(240, labelTxt.length * 6.2 + 12);
            const hLeft = Math.max(edRect.left + 8, Math.min(pageRight - estW, cx));
            const hTop = cTop - 16;
            if (hTop > edRect.top + 2 && canPlaceTag(hLeft, hTop, estW) && !overlapsGhost(hLeft, hTop, estW, 14)) {
              placedTags.push({ left: hLeft, top: hTop, width: estW });
              const tag = document.createElement('div');
              tag.className = 'dm-interline';
              tag.textContent = labelTxt;
              tag.style.left = `${hLeft}px`;
              tag.style.top = `${hTop}px`;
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
          if (top + h > edRect.top && top < edRect.bottom && !overlapsGhost(left, top, wBox, h)) {
            const box = document.createElement('div');
            box.className = 'dm-del-box';
            box.style.left = `${left}px`;
            box.style.top = `${top}px`;
            box.style.width = `${wBox}px`;
            box.style.height = `${h}px`;
            frag.appendChild(box);
          }
        }
      }
    }

    $nextBtn.textContent = visibleEditCount > 0 ? `↓ Next (${visibleEditCount})` : '✓ Page Clean';

    // 3. Render inline translucent cyan schematic ghost (pure schematic — zero floating popup bubbles!)
    if (ghostPlan?.mode === 'inline') {
      ghostPlan.lines.forEach((gl, li) => {
        const div = document.createElement('div');
        div.className = li === 0 ? 'dm-ghost-line' : 'dm-ghost-line dm-ghost-cont';
        div.style.left = `${gl.rect.left}px`;
        div.style.top = `${gl.rect.top}px`;
        div.style.width = `${gl.rect.width}px`;
        div.style.height = `${gl.rect.height}px`;
        div.style.font = ghostPlan.fontStr;
        div.style.fontSize = `${ghostPlan.fontSizePx}px`;
        div.style.lineHeight = `${ghostPlan.lineH}px`;

        if (li === 0) {
          const m = /^(\s*\S+)([\s\S]*)$/.exec(gl.text);
          if (m) div.innerHTML = `<span class="dm-g-next">${escapeHtml(m[1])}</span>${escapeHtml(m[2])}`;
          else div.textContent = gl.text;
        } else {
          div.textContent = gl.text;
        }
        frag.appendChild(div);
      });
    }

    // Atomic swap — prevents single-frame blank flash when typing!
    $liveLayer.replaceChildren(frag);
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
      $pct.textContent = `${pct}% Built`;
    } else if (alignedParas) {
      let visMatched = 0, visTarget = 0;
      for (const ap of alignedParas) {
        visMatched += ap.alignment.stats.matched;
        visTarget += ap.alignment.stats.totalTarget;
      }
      if (visTarget > 0) {
        const vp = Math.round((visMatched / visTarget) * 100);
        $fill.style.width = `${vp}%`;
        $pct.textContent = `${vp}% Built`;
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
    if (!ghost || !ghost.ghostText) {
      return { mode: 'complete', paraIdx: hitAp.targetPara.idx, rawLen: 0, x: cRect.left, y: cRect.top, skipWord: null };
    }

    // Pure schematic rule: if undeleted red text is still sitting at your cursor (ahead OR behind),
    // stay completely quiet so you can delete the red text cleanly first!
    if (ghost.hasWrongImmediatelyAhead) {
      return null;
    }

    const pageRect = hitLine.rect;
    const fontStr = hitLine.line.font || `${Math.round(cRect.height * 0.9)}px Arial`;
    const fontSizePx = hitLine.line.fontSize || Math.max(12, cRect.height * 0.88);
    const linePitch = hitLine.page.linePitch || Math.max(24, cRect.height * 1.8);
    const bodyLeftScreenX = pageRect.left + (hitAp.canvasPara.bodyLeftX || 96);
    const maxRightX = Math.min(
      pageRect.right - 20,
      Math.max(pageRect.right - 92, ...hitAp.canvasPara.lines.map(fl => fl.screenRight))
    );

    measureCtx.font = fontStr;
    const startX0 = cRect.left + 2.5;
    const availW0 = Math.max(20, maxRightX - startX0);
    const availWCont = Math.max(140, maxRightX - bodyLeftScreenX);

    // Word-wrap cleanly across at most 2 lines — NEVER chop a word mid-letter!
    const ghostLines = [];
    let rem = ghost.ghostText;
    let isFirst = true;
    const MAX_GHOST_LINES = 2;

    while (rem.length > 0 && ghostLines.length < MAX_GHOST_LINES) {
      const maxW = isFirst ? availW0 : availWCont;
      const xPos = isFirst ? startX0 : bodyLeftScreenX;

      if (measureCtx.measureText(rem).width <= maxW) {
        ghostLines.push({ text: rem, x: xPos, isCont: !isFirst });
        rem = '';
        break;
      }

      // Check if even the very first word doesn't fit on Line 1 (near right margin) -> wrap whole word to Line 2!
      const firstWordMatch = /^(\s*\S+)/.exec(rem);
      if (isFirst && firstWordMatch && measureCtx.measureText(firstWordMatch[1]).width > maxW && availW0 < availWCont * 0.45) {
        isFirst = false;
        continue;
      }

      let cut = rem.length;
      while (cut > 1 && measureCtx.measureText(rem.slice(0, cut)).width > maxW) {
        const sp = rem.lastIndexOf(' ', cut - 1);
        if (sp > 0) cut = sp;
        else break;
      }
      // If a single mega-word still exceeds maxW, hard-trim safely
      if (measureCtx.measureText(rem.slice(0, cut)).width > maxW) {
        while (cut > 1 && measureCtx.measureText(rem.slice(0, cut)).width > maxW) cut--;
      }

      let chunk = rem.slice(0, cut);
      rem = rem.slice(cut).replace(/^\s+/, '');
      if (ghostLines.length === MAX_GHOST_LINES - 1 && rem.length > 0) {
        chunk = chunk.replace(/\s+$/, '') + ' …';
      }
      ghostLines.push({ text: chunk, x: xPos, isCont: !isFirst });
      isFirst = false;
    }

    // Align the CSS text baseline directly to Google Docs' exact canvas baseline (`hitLine.rect.top + hitLine.line.baseY`)!
    // In Arial/Times with `line-height: 1.0`, the CSS alphabetic baseline sits at ~0.91 * fontSizePx below boxTop.
    const exactBaseScreenY = isTrailingEmptyLine
      ? (cRect.top + cRect.height * 0.80)
      : (hitLine.rect.top + hitLine.line.baseY);
    const cssLineH = Math.max(12, Math.round(fontSizePx * 1.0));
    const baselineOffsetFromBoxTop = Math.round(fontSizePx * 0.90);
    const lineBoxH = Math.min(Math.max(14, linePitch - 1), Math.max(cssLineH + 3, Math.round(fontSizePx * 1.22)));

    const positionedLines = [];
    const curLineIdxInPara = hitAp.canvasPara.lines.indexOf(hitLine);
    ghostLines.forEach((gl, li) => {
      const lineOffset = (!gl.isCont) ? 0 : (ghostLines[0].isCont ? li + 1 : li);
      const boxTop = Math.round(exactBaseScreenY + lineOffset * linePitch - baselineOffsetFromBoxTop);
      if (boxTop > edRect.bottom - 10) return;
      const textW = measureCtx.measureText(gl.text).width;
      let boxW = gl.isCont
        ? Math.min(maxRightX - gl.x + 10, Math.max(40, textW + 18))
        : Math.max(40, maxRightX - gl.x + 12);
      // On wrapped Line 2, never slice an underlying word in half (e.g. "his|torians" -> snap cleanly past "historians")!
      if (gl.isCont && curLineIdxInPara >= 0) {
        const underFl = hitAp.canvasPara.lines[curLineIdxInPara + lineOffset];
        if (underFl) {
          const rightEdge = gl.x + boxW;
          for (const uw of underFl.line.words) {
            const uLeft = underFl.rect.left + uw.x;
            const uRight = uLeft + uw.w;
            if (rightEdge > uLeft + 1 && rightEdge < uRight + 2) {
              boxW = Math.min(maxRightX - gl.x + 12, (uRight - gl.x) + 6);
              break;
            }
          }
        }
      }
      positionedLines.push({
        text: gl.text,
        isCont: gl.isCont,
        rect: {
          left: gl.x,
          top: boxTop,
          width: boxW,
          height: lineBoxH,
          right: gl.x + boxW,
          bottom: boxTop + lineBoxH
        }
      });
    });

    return {
      mode: 'inline',
      paraIdx: hitAp.targetPara.idx,
      rawLen: ghost.ghostText.length,
      fontStr,
      fontSizePx,
      lineH: cssLineH,
      lines: positionedLines,
      caretPos: { left: cRect.left, top: cRect.top },
      skipWord
    };
  }

  function jumpToNextEdit() {
    if (state.viewMode !== 'live') setViewMode('live');
    const caretEl =
      document.querySelector('#kix-current-user-cursor-caret.kix-cursor-caret') ||
      document.querySelector('.kix-cursor-caret');
    const cRect = caretEl ? caretEl.getBoundingClientRect() : null;
    const curY = cRect && cRect.height >= 6 ? cRect.top : 0;
    const curX = cRect && cRect.height >= 6 ? cRect.left : 0;

    if (state.visibleEdits.length > 0) {
      // Find first visible edit strictly after cursor (or wrap to first visible edit)
      let target = state.visibleEdits.find(e => e.top > curY + 8 || (Math.abs(e.top - curY) <= 8 && e.left > curX + 12));
      if (!target) target = state.visibleEdits[0];
      spawnFocusRing(target.left, target.top, target.width, target.height);
      const ed = document.querySelector('.kix-appview-editor');
      if (ed) {
        const edRect = ed.getBoundingClientRect();
        if (target.top < edRect.top + 80 || target.top > edRect.bottom - 120) {
          ed.scrollBy({ top: target.top - (edRect.top + edRect.height * 0.35), behavior: 'smooth' });
        }
      }
      showToast(target.kind === 'insert' ? 'Click at cyan + and type!' : 'Select red text and delete!');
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
      $updatedSheet.classList.remove('visible');
      return;
    }
    syncStageRect();
    const htmlParts = [
      `<div class="dm-u-banner"><span>✨ Updated Essay Preview — Black = already in your doc · Blue = remaining edits</span><span>Press Alt+V to return to Live Edit</span></div>`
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
      const tagText = status === 'complete' ? '✓ Done' : blk.isMoved ? '✂ Move' : `${pctBlk}% 📋`;

      const grouped = [];
      for (const t of tokens) {
        const last = grouped[grouped.length - 1];
        if (last && last.state === t.state) last.text += ' ' + t.text;
        else grouped.push({ state: t.state, text: t.text });
      }
      const wordsHtml = grouped
        .map(g => `<span class="dm-w-${g.state}">${escapeHtml(g.text)}</span>`)
        .join(' ');

      htmlParts.push(`
        <div class="dm-u-para kind-${blk.kind}">
          <span class="dm-u-tag ${tagClass}" data-copy-blk="${escapeHtml(blk.tgtText)}" title="Click to copy updated ${escapeHtml(blk.label)}">${tagText}</span>
          ${wordsHtml}
        </div>
      `);
    });
    $updatedSheet.innerHTML = htmlParts.join('');
    $updatedSheet.querySelectorAll('[data-copy-blk]').forEach(el => {
      el.addEventListener('click', () => {
        navigator.clipboard?.writeText(el.dataset.copyBlk);
        showToast('Copied updated paragraph ✓');
      });
    });
    $updatedSheet.classList.add('visible');
  }

  function rebuildFullBlueprint() {
    state.liveParaOverrides.clear();
    const src = state.modelText || extractModelChunkFallback();
    if (!src || !state.targetText) return;
    state.modelText = src;
    state.fullBlueprint = Engine.buildFullDocBlueprint(src, state.targetText);
    const { moves, stats } = state.fullBlueprint;
    $fill.style.width = `${stats.builtPct}%`;
    $pct.textContent = `${stats.builtPct}% Built`;

    if (moves.length > 0) {
      $movesBtn.style.display = 'inline-block';
      $movesBtn.textContent = `✂ ${moves.length} Move${moves.length > 1 ? 's' : ''}`;
      $movesPop.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="color:#c4b5fd;font-size:12px;">⚡ Smart Moves (Cut & Paste instead of retyping)</strong>
          <button class="dm-pill-btn" id="dm-close-moves">✕</button>
        </div>
        ${moves.map((m, i) => `
          <div class="dm-move-card">
            <div style="color:#38bdf8;font-weight:700;margin-bottom:4px;">Move #${i + 1}: ${escapeHtml(m.fromLabel)} → ${escapeHtml(m.toLabel)}</div>
            <div style="color:#cbd5e1;margin-bottom:6px;word-break:break-all;">${escapeHtml(m.targetText)}</div>
            <button class="dm-btn primary" data-copy="${escapeHtml(m.targetText)}">📋 Copy Moved Text</button>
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
      $updatedSheet.classList.remove('visible');
      renderLiveEdit();
    } else if (state.viewMode === 'updated') {
      $liveLayer.innerHTML = '';
      $hoverRoot.innerHTML = '';
      renderUpdatedView();
    } else {
      $liveLayer.innerHTML = '';
      $hoverRoot.innerHTML = '';
      $updatedSheet.classList.remove('visible');
    }
  }

  function setViewMode(mode) {
    state.viewMode = mode;
    shadow.querySelectorAll('#dm-view-seg button').forEach(b => b.classList.toggle('on', b.dataset.v === mode));
    renderCurrentMode();
  }

  function openBlueprintModal() {
    $modalRoot.innerHTML = `
      <div class="dm-modal-bg" id="dm-modal-bg">
        <div class="dm-modal">
          <h2>🧱 DocMatica Target Blueprint</h2>
          <p>Paste your target draft below to project a live Litematica-style schematic onto this Google Doc (stored locally per document).</p>
          <textarea id="dm-modal-ta" placeholder="Paste your revised essay or target text here...">${escapeHtml(state.targetText)}</textarea>
          <div class="dm-modal-btns">
            <button class="dm-btn" id="dm-m-preset">✨ Load Sample</button>
            <button class="dm-btn" id="dm-m-cancel">Cancel</button>
            <button class="dm-btn primary" id="dm-m-apply">🎯 Apply Blueprint</button>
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
      await Storage.set(STORAGE_KEY_BP, txt);
      $modalRoot.innerHTML = '';
      rebuildFullBlueprint();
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
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    if (k === 'v' || k === 'h') {
      const order = ['live', 'updated', 'real'];
      const next = order[(order.indexOf(state.viewMode) + 1) % order.length];
      setViewMode(next);
      showToast(next === 'live' ? '🎯 Live Edit' : next === 'updated' ? '✨ Updated View' : '👁 Real');
      e.preventDefault();
    } else if (k === 'n') {
      jumpToNextEdit();
      e.preventDefault();
    }
  });

  // Passive mouse hover tracking (never blocks clicks/selection!)
  let hoverRaf = null;
  document.addEventListener('mousemove', (e) => {
    state.lastMouse.x = e.clientX;
    state.lastMouse.y = e.clientY;
    if (state.viewMode !== 'live' || state.isMouseDown) return;
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = null;
      renderHoverCard();
    });
  }, { passive: true });
  document.addEventListener('mousedown', () => {
    state.isMouseDown = true;
    $hoverRoot.innerHTML = '';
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

  let caretObserverBound = false;
  function bindCaretObserver() {
    if (caretObserverBound) return;
    const caretEl = document.querySelector('#kix-current-user-cursor-caret.kix-cursor-caret') || document.querySelector('.kix-cursor-caret');
    const cursorWrapper = (caretEl && caretEl.closest('.kix-cursor')) || document.querySelector('.kix-cursor');
    if (cursorWrapper || caretEl) {
      caretObserverBound = true;
      const mo = new MutationObserver(scheduleCursorMoveRender);
      if (cursorWrapper) mo.observe(cursorWrapper, { attributes: true, attributeFilter: ['style', 'class'] });
      if (caretEl && caretEl !== cursorWrapper) mo.observe(caretEl, { attributes: true, attributeFilter: ['style', 'class'] });
    }
  }
  bindCaretObserver();
  setInterval(bindCaretObserver, 1000);

  window.addEventListener('resize', scheduleRender);
  function bindEditorScroll() {
    const ed = document.querySelector('.kix-appview-editor');
    if (ed && !ed.dataset.dmScrollBound) {
      ed.dataset.dmScrollBound = '1';
      ed.addEventListener('scroll', scheduleRender, { passive: true });
    }
  }
  bindEditorScroll();
  setInterval(bindEditorScroll, 1000);

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || !ev.data.__docmatica) return;
    if (ev.data.type === 'DOCMATICA_CANVAS_SNAPSHOT') {
      if (cursorOnlyTimer) { clearTimeout(cursorOnlyTimer); cursorOnlyTimer = null; }
      state.pages = ev.data.pages || [];
      if (ev.data.modelText && !state.modelText) {
        state.modelText = ev.data.modelText;
        rebuildFullBlueprint();
      } else if (!state.fullBlueprint) {
        rebuildFullBlueprint();
      }
      renderCurrentMode();
    }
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
            Storage.set(STORAGE_KEY_BP, preset.text);
            rebuildFullBlueprint();
            renderCurrentMode();
            sendResponse({ totalSteps: state.fullBlueprint?.stats?.missing || 0 });
          }
        } else if (msg.type === 'DOCMATICA_SET_BLUEPRINT' && msg.text) {
          state.targetText = msg.text;
          Storage.set(STORAGE_KEY_BP, msg.text);
          rebuildFullBlueprint();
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

    const req = () => window.postMessage({ __docmatica: true, type: 'DOCMATICA_REQUEST_SNAPSHOT' }, '*');
    req();
    setTimeout(req, 350);
    setTimeout(req, 1000);
    setTimeout(req, 2200);
  })();
})();
