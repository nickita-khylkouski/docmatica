/**
 * DocMatica v3.1 — Clip-Aware, Mount-Safe, Exact Word-Box MAIN-World Google Docs Canvas Hook
 *
 * Captures every `fillText` call into exact measured per-word bounding boxes (`ctx.measureText`)
 * with normalized CSS typography while faithfully tracking HTML5 Canvas 2D state:
 *  - Tracks `save()`/`restore()`/`beginPath()`/`rect()`/`roundRect()`/`moveTo()`/`lineTo()`/`clip()`
 *    (including `Path2D`) so Google Docs' clipped dirty-rect repaints ONLY clear words inside the
 *    dirty band and NEVER wipe untouched lines on the page.
 *  - Preserves runs painted onto offscreen/detached canvases when they mount into the DOM.
 *  - Handles canvas DOM recycling across pages (wipes immediately on >= 400px mounted tile jumps).
 *  - Preserves Retina kerning-adjacent glyphs (`'D'+'o'`, `'f'+'i'`, `'i'+'l'`) with zero dropped letters.
 *  - Computes line-level dominant non-italic fonts + per-word CSS fonts/baselines for seamless in-canvas reflow.
 *  - Explicitly skips DocMatica's own internal canvases (`data-docmatica-internal="1"` / `.dm-expand-canvas`)
 *    so internal reflow compositing never self-triggers snapshot loops.
 *  - Dual-channel IPC (`CustomEvent` + `window.postMessage`) + on-demand `forceCanvasRepaint()`.
 */
(function () {
  'use strict';

  const HOOK_VERSION = '3.7.0';
  if (window.__DOCMATICA_HOOK_V34__) return;
  window.__DOCMATICA_HOOK_V34__ = true;
  window.__DOCMATICA_HOOK_V33__ = true;
  window.__DOCMATICA_HOOK_V31__ = true;
  window.__DOCMATICA_HOOK_INSTALLED__ = true;

  function markHookDom(attr, val) {
    try {
      if (document.documentElement) {
        document.documentElement.setAttribute(attr, val);
      }
    } catch (_) {}
  }
  markHookDom('data-docmatica-hook', HOOK_VERSION);

  let snapshotSeq = 0;
  let diagFillTextCalls = 0;
  let diagClippedOut = 0;
  let patchedFillText = false;
  const hookErrors = [];
  function recordErr(tag, err) {
    try {
      if (hookErrors.length < 8) {
        hookErrors.push(`${tag}: ${err && err.message ? err.message : String(err)}`);
      }
    } catch (_) {}
  }

  const canvasWordsMap = new WeakMap();
  const canvasTileTopPx = new WeakMap();
  const canvasVersionMap = new WeakMap();
  const canvasLinesCache = new WeakMap();
  const ctxStateMap = new WeakMap();
  const canvasToCtxMap = new WeakMap();
  const path2DBoundsMap = new WeakMap();
  const path2DRectsMap = new WeakMap();
  const BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
  const wordWidthCache = new Map();
  const fullMetricsCache = new Map();
  let nextCanvasUid = 1;

  function bumpCanvasVersion(c) {
    if (!c) return;
    canvasVersionMap.set(c, (canvasVersionMap.get(c) || 0) + 1);
  }

  function measureWordFast(ctx, fontStr, str) {
    const key = fontStr + '\0' + str;
    let w = wordWidthCache.get(key);
    if (w !== undefined) return w;
    w = ctx.measureText(str).width;
    if (wordWidthCache.size > 8000) wordWidthCache.clear();
    wordWidthCache.set(key, w);
    return w;
  }

  function measureFullFast(ctx, fontStr, str, fontSize) {
    const key = fontStr + '\0' + str;
    let m = fullMetricsCache.get(key);
    if (m !== undefined) return m;
    const raw = ctx.measureText(str);
    m = {
      width: raw.width,
      ascent: raw.actualBoundingBoxAscent || fontSize * 0.82,
      descent: raw.actualBoundingBoxDescent || fontSize * 0.22
    };
    if (fullMetricsCache.size > 6000) fullMetricsCache.clear();
    fullMetricsCache.set(key, m);
    return m;
  }

  function isDocmaticaInternalCanvas(c) {
    try {
      return Boolean(
        c &&
        ((c.dataset && c.dataset.docmaticaInternal === '1') ||
          (c.classList && c.classList.contains('dm-expand-canvas')))
      );
    } catch (_) {
      return false;
    }
  }

  function getCtxState(ctx) {
    if (ctx && ctx.canvas) canvasToCtxMap.set(ctx.canvas, ctx);
    let st = ctxStateMap.get(ctx);
    if (!st) {
      st = {
        clipStack: [],
        curClip: null,         // { left, top, right, bottom } in raw canvas backing-bitmap px
        hasUnknownClip: false, // true if clip() was called with an unmeasured Path2D or curve path
        pathBounds: null,      // { left, top, right, bottom } in raw canvas backing-bitmap px
        pathRects: [],         // individual rects accumulated since beginPath() for multi-line selection fills
        pathHasUntracked: false
      };
      ctxStateMap.set(ctx, st);
    }
    return st;
  }

  function transformPoint(m, x, y) {
    return {
      x: m.a * x + m.c * y + m.e,
      y: m.b * x + m.d * y + m.f
    };
  }

  function expandBounds(b, px, py) {
    if (!b) return { left: px, top: py, right: px, bottom: py };
    if (px < b.left) b.left = px;
    if (px > b.right) b.right = px;
    if (py < b.top) b.top = py;
    if (py > b.bottom) b.bottom = py;
    return b;
  }

  function expandRectBounds(b, m, x, y, w, h) {
    const p1 = transformPoint(m, x, y);
    const p2 = transformPoint(m, x + w, y);
    const p3 = transformPoint(m, x + w, y + h);
    const p4 = transformPoint(m, x, y + h);
    b = expandBounds(b, p1.x, p1.y);
    b = expandBounds(b, p2.x, p2.y);
    b = expandBounds(b, p3.x, p3.y);
    b = expandBounds(b, p4.x, p4.y);
    return b;
  }

  function intersectRect(a, b) {
    if (!a) return b ? { ...b } : null;
    if (!b) return { ...a };
    return {
      left: Math.max(a.left, b.left),
      top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right),
      bottom: Math.min(a.bottom, b.bottom)
    };
  }

  // Track Path2D bounding boxes in local user-space coordinates for `ctx.clip(path2d)`
  try {
    if (typeof Path2D !== 'undefined' && Path2D.prototype && !Path2D.prototype.__docmaticaPatched) {
      Path2D.prototype.__docmaticaPatched = true;
      const pRect = Path2D.prototype.rect;
      if (pRect) {
        Path2D.prototype.rect = function (x, y, w, h) {
          try {
            let b = path2DBoundsMap.get(this) || null;
            b = expandBounds(b, x, y);
            b = expandBounds(b, x + w, y + h);
            path2DBoundsMap.set(this, b);
            let rects = path2DRectsMap.get(this);
            if (!rects) { rects = []; path2DRectsMap.set(this, rects); }
            if (rects.length < 200) rects.push({ x, y, w, h });
          } catch (_) {}
          return pRect.apply(this, arguments);
        };
      }
      const pRoundRect = Path2D.prototype.roundRect;
      if (pRoundRect) {
        Path2D.prototype.roundRect = function (x, y, w, h) {
          try {
            let b = path2DBoundsMap.get(this) || null;
            b = expandBounds(b, x, y);
            b = expandBounds(b, x + w, y + h);
            path2DBoundsMap.set(this, b);
            let rects = path2DRectsMap.get(this);
            if (!rects) { rects = []; path2DRectsMap.set(this, rects); }
            if (rects.length < 200) rects.push({ x, y, w, h });
          } catch (_) {}
          return pRoundRect.apply(this, arguments);
        };
      }
      const pMoveTo = Path2D.prototype.moveTo;
      if (pMoveTo) {
        Path2D.prototype.moveTo = function (x, y) {
          try {
            path2DBoundsMap.set(this, expandBounds(path2DBoundsMap.get(this) || null, x, y));
          } catch (_) {}
          return pMoveTo.apply(this, arguments);
        };
      }
      const pLineTo = Path2D.prototype.lineTo;
      if (pLineTo) {
        Path2D.prototype.lineTo = function (x, y) {
          try {
            path2DBoundsMap.set(this, expandBounds(path2DBoundsMap.get(this) || null, x, y));
          } catch (_) {}
          return pLineTo.apply(this, arguments);
        };
      }
    }
  } catch (_) {}

  /**
   * Returns numeric vertical page tile offset when canvas is mounted in DOM, or `null` if offscreen/detached.
   */
  function getTileTopPx(canvas) {
    if (!canvas) return null;
    if (canvas.isConnected === false || !canvas.parentElement) return null;
    let el = canvas;
    for (let d = 0; d < 6 && el; d++) {
      if (el.style && el.style.top && el.style.top !== '0px') {
        const v = parseFloat(el.style.top);
        if (!isNaN(v)) return v;
      }
      if (el.classList && el.classList.contains('kix-page-paginated')) {
        return Math.round(el.offsetTop || 0);
      }
      el = el.parentElement;
    }
    return Math.round(canvas.offsetTop || 0);
  }

  /**
   * Ensure a canvas has a runs array, NEVER wiping runs when an offscreen-painted canvas mounts into
   * the DOM or when layout jitters by a few pixels. Wipes immediately on true >= 400px page recycling.
   */
  function ensureFreshCanvas(canvas) {
    if (!canvas) return [];
    const curTop = getTileTopPx(canvas);
    const prevTop = canvasTileTopPx.get(canvas);

    if (prevTop !== undefined && prevTop !== null && curTop !== null) {
      if (Math.abs(curTop - prevTop) >= 400) {
        canvasWordsMap.set(canvas, []);
        if (window.__DOCMATICA_SEL_MAP__) window.__DOCMATICA_SEL_MAP__.set(canvas, []);
        bumpCanvasVersion(canvas);
      }
    }
    if (curTop !== null) {
      canvasTileTopPx.set(canvas, curTop);
    }

    let arr = canvasWordsMap.get(canvas);
    if (!arr) {
      arr = [];
      canvasWordsMap.set(canvas, arr);
    }
    return arr;
  }

  function parseFontSize(fontStr) {
    if (!fontStr) return 15;
    const m = /(\d+(?:\.\d+)?)px/i.exec(fontStr);
    return m ? parseFloat(m[1]) : 15;
  }

  function normalizeCssFont(fontStr, cssFontSize) {
    const fz = Math.max(8, Math.min(96, Number(cssFontSize) || 15));
    const fzStr = `${Math.round(fz * 100) / 100}px`;
    if (!fontStr) return `${fzStr} Arial`;
    if (/\d+(?:\.\d+)?px/i.test(fontStr)) {
      return fontStr.replace(/\d+(?:\.\d+)?px/i, fzStr);
    }
    return `${fzStr} ${fontStr}`;
  }

  function pickDominantFont(runs) {
    if (!runs || !runs.length) return '15px Arial';
    const weights = new Map();
    for (const r of runs) {
      const f = r.font || '15px Arial';
      const len = Math.max(1, (r.text || '').length);
      // Slight preference for non-italic fonts so a single italicized title word doesn't hijack a line's base font
      const isItalic = /\b(?:italic|oblique)\b/i.test(f);
      const score = len * (isItalic ? 0.65 : 1.0);
      weights.set(f, (weights.get(f) || 0) + score);
    }
    let bestFont = runs[0].font || '15px Arial';
    let bestScore = -1;
    for (const [f, sc] of weights.entries()) {
      if (sc > bestScore) {
        bestScore = sc;
        bestFont = f;
      }
    }
    return bestFont;
  }

  function isWhiteColor(fillStyle) {
    const fs = String(fillStyle || '').toLowerCase().replace(/\s+/g, '');
    return (
      fs === '#ffffff' ||
      fs === '#fff' ||
      fs === 'white' ||
      fs === 'rgb(255,255,255)' ||
      fs === 'rgba(255,255,255,1)'
    );
  }

  let publishRafQueued = false;
  let publishFallbackTimer = null;
  let publishThrottleTimer = null;
  let lastPublishTs = 0;
  function schedulePublish(delayMs = 0) {
    if (delayMs > 0) {
      if (publishFallbackTimer) return;
      publishFallbackTimer = setTimeout(() => {
        publishFallbackTimer = null;
        publishSnapshot();
      }, delayMs);
      return;
    }
    // Cancel any pending clear-only debounce when real fillText arrives
    if (publishFallbackTimer) {
      clearTimeout(publishFallbackTimer);
      publishFallbackTimer = null;
    }
    // Coalesce burst fillText calls to max ~1 snapshot per 28ms so Google Docs stays buttery smooth!
    const sinceLast = performance.now() - lastPublishTs;
    if (sinceLast < 28) {
      if (!publishThrottleTimer) {
        publishThrottleTimer = setTimeout(() => {
          publishThrottleTimer = null;
          publishSnapshot();
        }, Math.max(8, 28 - sinceLast));
      }
      return;
    }
    if (publishRafQueued) return;
    publishRafQueued = true;
    const flush = () => {
      publishRafQueued = false;
      publishSnapshot();
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(flush);
    } else {
      Promise.resolve().then(flush);
    }
  }

  // Wipe tracked runs whenever canvas backing bitmap is genuinely resized/reset via width/height setter
  try {
    for (const prop of ['width', 'height']) {
      const desc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, prop);
      if (desc && desc.set && desc.configurable) {
        Object.defineProperty(HTMLCanvasElement.prototype, prop, {
          configurable: true,
          enumerable: desc.enumerable,
          get: desc.get,
          set: function (val) {
            try {
              if (!isDocmaticaInternalCanvas(this)) {
                canvasWordsMap.set(this, []);
                bumpCanvasVersion(this);
                const ctx = canvasToCtxMap.get(this);
                if (ctx) ctxStateMap.delete(ctx);
              }
            } catch (_) {}
            return desc.set.call(this, val);
          }
        });
      }
    }
  } catch (_) {}

  function clearBand(c, x, y, w, h, m, st) {
    const runs = ensureFreshCanvas(c);
    if (!runs.length) return false;

    const rawRect = expandRectBounds(null, m, x, y, w, h);
    const effective = st && st.curClip ? intersectRect(rawRect, st.curClip) : rawRect;
    if (!effective) return false;

    const cw = effective.right - effective.left;
    const ch = effective.bottom - effective.top;
    if (cw <= 1 || ch <= 1) return false;

    // If an unmeasured Path2D clip is active, NEVER wipe the whole page on a full-canvas clear!
    if (st && st.hasUnknownClip && !st.curClip && cw >= c.width * 0.45 && ch >= c.height * 0.35) {
      return false;
    }

    // Exact geometric overlap against the post-clip clear rect (never wipes untouched lines above!)
    let writeIdx = 0;
    const len = runs.length;
    for (let i = 0; i < len; i++) {
      const r = runs[i];
      const ovX = Math.min(r.rawX + r.rawW, effective.right) - Math.max(r.rawX, effective.left);
      const ovY = Math.min(r.rawY + r.rawH, effective.bottom) - Math.max(r.rawY, effective.top);
      const hit = ovX > 0 && ovY > 0 && ovY >= r.rawH * 0.35 && ovX >= r.rawW * 0.25;
      if (!hit) {
        if (writeIdx !== i) runs[writeIdx] = r;
        writeIdx++;
      }
    }
    if (writeIdx !== len) {
      runs.length = writeIdx;
      bumpCanvasVersion(c);
      return true;
    }
    return false;
  }

  function safePatch(proto, prop, wrap) {
    try {
      const orig = proto[prop];
      if (typeof orig !== 'function') return false;
      const wrapped = wrap(orig);
      try {
        proto[prop] = wrapped;
        return proto[prop] === wrapped;
      } catch (_) {
        Object.defineProperty(proto, prop, {
          value: wrapped,
          configurable: true,
          writable: true
        });
        return proto[prop] === wrapped;
      }
    } catch (err) {
      recordErr(`patch:${prop}`, err);
      return false;
    }
  }

  function patchContextProto(proto, isMain2D = false) {
    if (!proto || proto.__docmaticaPatchedV31) return;
    try {
      proto.__docmaticaPatchedV31 = true;
      proto.__docmaticaPatchedV22 = true;
      proto.__docmaticaPatchedV21 = true;
    } catch (_) {}

    safePatch(proto, 'save', (origSave) => function () {
      try {
        if (!isDocmaticaInternalCanvas(this.canvas)) {
          const st = getCtxState(this);
          st.clipStack.push({
            clip: st.curClip ? { ...st.curClip } : null,
            hasUnknownClip: st.hasUnknownClip
          });
          if (st.clipStack.length > 64) st.clipStack.shift();
        }
      } catch (_) {}
      return origSave.apply(this, arguments);
    });

    safePatch(proto, 'restore', (origRestore) => function () {
      try {
        if (!isDocmaticaInternalCanvas(this.canvas)) {
          const st = getCtxState(this);
          const prev = st.clipStack.pop();
          if (prev) {
            st.curClip = prev.clip;
            st.hasUnknownClip = prev.hasUnknownClip;
          } else {
            st.curClip = null;
            st.hasUnknownClip = false;
          }
        }
      } catch (_) {}
      return origRestore.apply(this, arguments);
    });

    safePatch(proto, 'reset', (origReset) => function () {
      try {
        if (!isDocmaticaInternalCanvas(this.canvas)) {
          const st = getCtxState(this);
          st.clipStack = [];
          st.curClip = null;
          st.hasUnknownClip = false;
          st.pathBounds = null;
          st.pathRects = [];
          st.pathHasUntracked = false;
          if (this.canvas) {
            canvasWordsMap.set(this.canvas, []);
            if (window.__DOCMATICA_SEL_MAP__) window.__DOCMATICA_SEL_MAP__.set(this.canvas, []);
          }
        }
      } catch (_) {}
      return origReset.apply(this, arguments);
    });

    safePatch(proto, 'beginPath', (origBeginPath) => function () {
      try {
        if (!isDocmaticaInternalCanvas(this.canvas)) {
          const st = getCtxState(this);
          st.pathBounds = null;
          st.pathRects = [];
          st.pathHasUntracked = false;
        }
      } catch (_) {}
      return origBeginPath.apply(this, arguments);
    });

    safePatch(proto, 'rect', (origRect) => function (x, y, w, h) {
      try {
        if (!isDocmaticaInternalCanvas(this.canvas)) {
          const st = getCtxState(this);
          const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
          st.pathBounds = expandRectBounds(st.pathBounds, m, x, y, w, h);
          if (st.pathRects.length < 200) {
            st.pathRects.push(expandRectBounds(null, m, x, y, w, h));
          }
        }
      } catch (_) {}
      return origRect.apply(this, arguments);
    });

    safePatch(proto, 'roundRect', (origRoundRect) => function (x, y, w, h) {
      try {
        if (!isDocmaticaInternalCanvas(this.canvas)) {
          const st = getCtxState(this);
          const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
          st.pathBounds = expandRectBounds(st.pathBounds, m, x, y, w, h);
          if (st.pathRects.length < 200) {
            st.pathRects.push(expandRectBounds(null, m, x, y, w, h));
          }
        }
      } catch (_) {}
      return origRoundRect.apply(this, arguments);
    });

    for (const curveMethod of ['arc', 'arcTo', 'ellipse', 'bezierCurveTo', 'quadraticCurveTo']) {
      safePatch(proto, curveMethod, (origCurve) => function () {
        try {
          if (!isDocmaticaInternalCanvas(this.canvas)) getCtxState(this).pathHasUntracked = true;
        } catch (_) {}
        return origCurve.apply(this, arguments);
      });
    }

    safePatch(proto, 'moveTo', (origMoveTo) => function (x, y) {
      try {
        if (!isDocmaticaInternalCanvas(this.canvas)) {
          const st = getCtxState(this);
          const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
          const p = transformPoint(m, x, y);
          st.pathBounds = expandBounds(st.pathBounds, p.x, p.y);
        }
      } catch (_) {}
      return origMoveTo.apply(this, arguments);
    });

    safePatch(proto, 'lineTo', (origLineTo) => function (x, y) {
      try {
        if (!isDocmaticaInternalCanvas(this.canvas)) {
          const st = getCtxState(this);
          const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
          const p = transformPoint(m, x, y);
          st.pathBounds = expandBounds(st.pathBounds, p.x, p.y);
        }
      } catch (_) {}
      return origLineTo.apply(this, arguments);
    });

    safePatch(proto, 'clip', (origClip) => function (arg0) {
      try {
        if (!isDocmaticaInternalCanvas(this.canvas)) {
          const st = getCtxState(this);
          if (typeof Path2D !== 'undefined' && arg0 instanceof Path2D) {
            const pb = path2DBoundsMap.get(arg0);
            if (pb) {
              const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
              const raw = expandRectBounds(null, m, pb.left, pb.top, pb.right - pb.left, pb.bottom - pb.top);
              st.curClip = intersectRect(st.curClip, raw);
            } else {
              st.hasUnknownClip = true;
            }
          } else if (st.pathBounds && !st.pathHasUntracked) {
            st.curClip = intersectRect(st.curClip, st.pathBounds);
          } else {
            st.hasUnknownClip = true;
          }
        }
      } catch (_) {}
      return origClip.apply(this, arguments);
    });

    // Track blue text-selection highlight rectangles painted onto Google Docs' canvas tiles
    const selectionRectsMap = window.__DOCMATICA_SEL_MAP__ || (window.__DOCMATICA_SEL_MAP__ = new WeakMap());

    function isBlueSelectionColor(style) {
      if (typeof style !== 'string') return false;
      const s = style.trim().toLowerCase();
      if (!s || s === '#fff' || s === '#ffffff' || s === 'white' || s === '#000' || s === '#000000' || s === 'black') return false;
      let r = -1, g = -1, b = -1, a = 1;
      const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
      if (hex) {
        const h = hex[1];
        if (h.length === 3) {
          r = parseInt(h[0] + h[0], 16); g = parseInt(h[1] + h[1], 16); b = parseInt(h[2] + h[2], 16);
        } else {
          r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16);
        }
      } else {
        const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(s);
        if (rgb) {
          r = +rgb[1]; g = +rgb[2]; b = +rgb[3]; a = rgb[4] !== undefined ? +rgb[4] : 1;
        }
      }
      if (r < 0 || a < 0.08) return false;
      // Google Docs selection blue: #b4d5fe / rgb(180,213,254) / rgba(172,206,247,...) / rgba(66,133,244,...)
      return b >= 140 && b > r + 15 && b >= g;
    }

    function clearSelectionBand(c, x, y, w, h, m, st) {
      const list = selectionRectsMap.get(c);
      if (!list || !list.length) return false;
      const raw = expandRectBounds(null, m, x, y, w, h);
      const eff = st && st.curClip ? intersectRect(raw, st.curClip) : raw;
      if (!eff) return false;
      const cw = c.width || 816;
      const ch = c.height || 1056;
      if ((eff.right - eff.left) >= cw * 0.85 && (eff.bottom - eff.top) >= ch * 0.85) {
        selectionRectsMap.set(c, []);
        return true;
      }
      let write = 0;
      for (let i = 0; i < list.length; i++) {
        const sr = list[i];
        const ovX = Math.min(sr.rawX + sr.rawW, eff.right) - Math.max(sr.rawX, eff.left);
        const ovY = Math.min(sr.rawY + sr.rawH, eff.bottom) - Math.max(sr.rawY, eff.top);
        if (ovX > 1 && ovY > 1) continue;
        list[write++] = sr;
      }
      if (write === list.length) return false;
      list.length = write;
      return true;
    }

    function recordSelectionRect(c, x, y, w, h, m, st) {
      const raw = expandRectBounds(null, m, x, y, w, h);
      const eff = st && st.curClip ? intersectRect(raw, st.curClip) : raw;
      if (!eff) return false;
      const bw = eff.right - eff.left;
      const bh = eff.bottom - eff.top;
      const scaleY = (c.height && c.getBoundingClientRect().height) ? c.getBoundingClientRect().height / c.height : 1;
      const cssH = bh * scaleY;
      const cssW = bw * scaleY;
      const isDedicatedSel = Boolean(c.classList && c.classList.contains('kix-canvas-tile-selection'));
      const maxCssH = isDedicatedSel ? 900 : 95;
      if (cssW < 4 || cssH < 6 || cssH > maxCssH) return false;
      let list = selectionRectsMap.get(c);
      if (!list) { list = []; selectionRectsMap.set(c, list); }
      // Avoid exact duplicate rects
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (Math.abs(s.rawX - eff.left) < 2 && Math.abs(s.rawY - eff.top) < 2 && Math.abs(s.rawW - bw) < 2 && Math.abs(s.rawH - bh) < 2) {
          return false;
        }
      }
      list.push({ rawX: eff.left, rawY: eff.top, rawW: bw, rawH: bh });
      return true;
    }

    safePatch(proto, 'clearRect', (origClearRect) => function (x, y, w, h) {
      try {
        const c = this.canvas;
        if (c && !isDocmaticaInternalCanvas(c)) {
          const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
          const st = getCtxState(this);
          const selCleared = clearSelectionBand(c, x, y, w, h, m, st);
          if (canvasWordsMap.has(c)) {
            const removed = clearBand(c, x, y, w, h, m, st);
            if ((removed || selCleared) && c.classList && c.classList.contains('kix-canvas-tile-content')) schedulePublish(55);
          } else if (selCleared && c.classList && c.classList.contains('kix-canvas-tile-selection')) {
            schedulePublish(35);
          }
        }
      } catch (_) {}
      return origClearRect.apply(this, arguments);
    });

    safePatch(proto, 'fillRect', (origFillRect) => function (x, y, w, h) {
      try {
        const c = this.canvas;
        if (c && !isDocmaticaInternalCanvas(c)) {
          const gco = this.globalCompositeOperation || 'source-over';
          const alpha = this.globalAlpha === undefined ? 1 : this.globalAlpha;
          const isSelCanvas = Boolean(c.classList && c.classList.contains('kix-canvas-tile-selection'));
          const isContentCanvas = Boolean(c.classList && c.classList.contains('kix-canvas-tile-content'));
          if (gco === 'source-over' && alpha >= 0.85 && isWhiteColor(this.fillStyle)) {
            const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
            const st = getCtxState(this);
            const selCleared = clearSelectionBand(c, x, y, w, h, m, st);
            if (canvasWordsMap.has(c)) {
              const removed = clearBand(c, x, y, w, h, m, st);
              if ((removed || selCleared) && isContentCanvas) schedulePublish(55);
            } else if (selCleared && isSelCanvas) {
              schedulePublish(35);
            }
          } else if ((isSelCanvas && !isWhiteColor(this.fillStyle) && alpha >= 0.08) || (isContentCanvas && isBlueSelectionColor(this.fillStyle))) {
            const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
            if (recordSelectionRect(c, x, y, w, h, m, getCtxState(this))) {
              schedulePublish(35);
            }
          }
        }
      } catch (_) {}
      return origFillRect.apply(this, arguments);
    });

    safePatch(proto, 'fill', (origFill) => function (arg0) {
      try {
        const c = this.canvas;
        if (c && !isDocmaticaInternalCanvas(c)) {
          const isSelCanvas = Boolean(c.classList && c.classList.contains('kix-canvas-tile-selection'));
          const isContentCanvas = Boolean(c.classList && c.classList.contains('kix-canvas-tile-content'));
          const gco = this.globalCompositeOperation || 'source-over';
          const alpha = this.globalAlpha === undefined ? 1 : this.globalAlpha;
          if (gco === 'source-over' && alpha >= 0.85 && isWhiteColor(this.fillStyle)) {
            const st = getCtxState(this);
            let pb = null;
            if (typeof Path2D !== 'undefined' && arg0 instanceof Path2D) {
              const rawPb = path2DBoundsMap.get(arg0);
              if (rawPb) {
                const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
                pb = expandRectBounds(null, m, rawPb.left, rawPb.top, rawPb.right - rawPb.left, rawPb.bottom - rawPb.top);
              }
            } else if (st.pathBounds && !st.pathHasUntracked) {
              pb = st.pathBounds;
            }
            if (pb) {
              const id = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
              const selCleared = clearSelectionBand(c, pb.left, pb.top, pb.right - pb.left, pb.bottom - pb.top, id, st);
              if (canvasWordsMap.has(c)) {
                const removed = clearBand(c, pb.left, pb.top, pb.right - pb.left, pb.bottom - pb.top, id, st);
                if ((removed || selCleared) && isContentCanvas) schedulePublish(55);
              }
            }
          } else if ((isSelCanvas && !isWhiteColor(this.fillStyle)) || (isContentCanvas && isBlueSelectionColor(this.fillStyle))) {
            const st = getCtxState(this);
            const id = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
            let recordedAny = false;
            if (typeof Path2D !== 'undefined' && arg0 instanceof Path2D) {
              const pRects = path2DRectsMap.get(arg0);
              const m = this.getTransform ? this.getTransform() : id;
              if (pRects && pRects.length > 0) {
                for (let ri = 0; ri < pRects.length; ri++) {
                  const pr = pRects[ri];
                  if (recordSelectionRect(c, pr.x, pr.y, pr.w, pr.h, m, st)) recordedAny = true;
                }
              } else {
                const rawPb = path2DBoundsMap.get(arg0);
                if (rawPb) {
                  const pb = expandRectBounds(null, m, rawPb.left, rawPb.top, rawPb.right - rawPb.left, rawPb.bottom - rawPb.top);
                  if (recordSelectionRect(c, pb.left, pb.top, pb.right - pb.left, pb.bottom - pb.top, id, st)) recordedAny = true;
                }
              }
            } else if (st.pathRects && st.pathRects.length > 0 && !st.pathHasUntracked) {
              for (let ri = 0; ri < st.pathRects.length; ri++) {
                const pr = st.pathRects[ri];
                if (recordSelectionRect(c, pr.left, pr.top, pr.right - pr.left, pr.bottom - pr.top, id, st)) recordedAny = true;
              }
            } else if (st.pathBounds && !st.pathHasUntracked) {
              const pb = st.pathBounds;
              if (recordSelectionRect(c, pb.left, pb.top, pb.right - pb.left, pb.bottom - pb.top, id, st)) recordedAny = true;
            }
            if (recordedAny) {
              schedulePublish(35);
            }
          }
        }
      } catch (_) {}
      return origFill.apply(this, arguments);
    });

    const okFill = safePatch(proto, 'fillText', (origFillText) => function (text, x, y, maxWidth) {
      try {
        const c = this.canvas;
        if (isDocmaticaInternalCanvas(c)) {
          return origFillText.apply(this, arguments);
        }
        const str = text == null ? '' : String(text);
        const alpha = this.globalAlpha === undefined ? 1 : this.globalAlpha;
        if (c && str.length > 0 && alpha >= 0.05 && !isWhiteColor(this.fillStyle)) {
          diagFillTextCalls++;
          const runs = ensureFreshCanvas(c);
          const st = getCtxState(this);
          const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
          const scaleX = Math.hypot(m.a, m.b) || 1;
          const scaleY = Math.hypot(m.c, m.d) || 1;
          const fontStr = this.font || '15px Arial';
          const fontSize = parseFontSize(fontStr);
          const fullMetrics = measureFullFast(this, fontStr, str, fontSize);
          const ascent = fullMetrics.ascent;
          const descent = fullMetrics.descent;

          const totalUserW = maxWidth !== undefined ? Math.min(fullMetrics.width, maxWidth) : fullMetrics.width;
          const widthCompression = fullMetrics.width > 0 ? totalUserW / fullMetrics.width : 1;
          const rawH = Math.max(fontSize * 1.15, ascent + descent) * scaleY;

          let baseRawX = m.a * x + m.c * y + m.e;
          if (this.textAlign === 'center') baseRawX -= (totalUserW * scaleX) / 2;
          else if (this.textAlign === 'right' || this.textAlign === 'end') baseRawX -= totalUserW * scaleX;

          const anchorY = m.b * x + m.d * y + m.f;
          let rawY = anchorY - ascent * scaleY;
          const tb = this.textBaseline || 'alphabetic';
          if (tb === 'top' || tb === 'hanging') rawY = anchorY;
          else if (tb === 'middle') rawY = anchorY - rawH / 2;
          else if (tb === 'bottom' || tb === 'ideographic') rawY = anchorY - rawH;
          const rawBaseY = rawY + ascent * scaleY;

          // Strip invisible Unicode bidi control characters (\u202D LRO, \u202C PDF, zero-width spaces)
          // that Google Docs wraps around EVERY fillText() line!
          const tokenRe = /\S+/g;
          let tm;
          let addedAny = false;
          while ((tm = tokenRe.exec(str)) !== null) {
            const rawToken = tm[0];
            const word = rawToken.replace(BIDI_RE, '');
            if (!word) continue;
            const isExactSingle = tm.index === 0 && rawToken.length === str.length && word.length === rawToken.length;
            const prefixW = tm.index > 0 ? measureWordFast(this, fontStr, str.slice(0, tm.index)) * widthCompression : 0;
            const wordW = isExactSingle ? fullMetrics.width * widthCompression : measureWordFast(this, fontStr, word) * widthCompression;
            const rawX = baseRawX + prefixW * scaleX;
            const rawW = Math.max(2, wordW * scaleX);

            // Permissive clip acceptance so partially clipped words during dirty-band repaints are never lost
            if (st.curClip && !st.hasUnknownClip) {
              const cwClip = st.curClip.right - st.curClip.left;
              const chClip = st.curClip.bottom - st.curClip.top;
              if (cwClip >= 4 && chClip >= 4) {
                const ovX = Math.min(rawX + rawW, st.curClip.right) - Math.max(rawX, st.curClip.left);
                const ovY = Math.min(rawY + rawH, st.curClip.bottom) - Math.max(rawY, st.curClip.top);
                if (ovX <= 1 || ovY <= 2) {
                  diagClippedOut++;
                  continue;
                }
              }
            }

            // Only prune an old run if it is a true same-origin redraw (same X + same baseline + >=80% overlap) —
            // NEVER prune kerning-adjacent glyphs like 'D'+'o', 'f'+'i', or 'l'+'i' on Retina displays!
            for (let k = runs.length - 1; k >= Math.max(0, runs.length - 200); k--) {
              const prev = runs[k];
              if (Math.abs(prev.rawBaseY - rawBaseY) < Math.max(3, rawH * 0.28)) {
                const sameOriginX = Math.abs(prev.rawX - rawX) <= Math.max(1.5, scaleX * 1.0);
                if (!sameOriginX) continue;
                const overlapW = Math.min(prev.rawX + prev.rawW, rawX + rawW) - Math.max(prev.rawX, rawX);
                const minW = Math.min(prev.rawW, rawW);
                if (overlapW > 0 && overlapW >= minW * 0.80) {
                  runs.splice(k, 1);
                }
              }
            }
            if (runs.length > 10000) runs.splice(0, 5000);

            runs.push({
              text: word,
              font: fontStr,
              rawX,
              rawY,
              rawBaseY,
              rawW,
              rawH,
              fontSize: fontSize * scaleY
            });
            addedAny = true;
          }
          if (addedAny) bumpCanvasVersion(c);

          if (c.classList && c.classList.contains('kix-canvas-tile-content')) {
            schedulePublish();
          } else if (c.width >= 300 && c.height >= 300) {
            schedulePublish(80);
          }
        }
      } catch (_) {}
      return origFillText.apply(this, arguments);
    });
    if (isMain2D && okFill) patchedFillText = true;

    safePatch(proto, 'drawImage', (origDrawImage) => function (image) {
      try {
        const dst = this.canvas;
        if (isDocmaticaInternalCanvas(dst)) {
          return origDrawImage.apply(this, arguments);
        }
        const isCanvas =
          image instanceof HTMLCanvasElement ||
          (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas);
        if (dst && isCanvas && canvasWordsMap.has(image)) {
          const srcRuns = canvasWordsMap.get(image);
          if (srcRuns && srcRuns.length > 0) {
            let sx = 0, sy = 0, sw = image.width, sh = image.height;
            let dx = 0, dy = 0, dw = image.width, dh = image.height;
            if (arguments.length === 3) { dx = arguments[1]; dy = arguments[2]; }
            else if (arguments.length === 5) { dx = arguments[1]; dy = arguments[2]; dw = arguments[3]; dh = arguments[4]; }
            else if (arguments.length >= 9) {
              sx = arguments[1]; sy = arguments[2]; sw = arguments[3]; sh = arguments[4];
              dx = arguments[5]; dy = arguments[6]; dw = arguments[7]; dh = arguments[8];
            }

            const m = this.getTransform ? this.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
            const scaleX = Math.hypot(m.a, m.b) || 1;
            const scaleY = Math.hypot(m.c, m.d) || 1;
            const st = getCtxState(this);
            const rawDst = expandRectBounds(null, m, dx, dy, dw, dh);
            const effDst = st.curClip ? intersectRect(rawDst, st.curClip) : rawDst;

            const dstRuns = ensureFreshCanvas(dst).filter(r => {
              if (!effDst) return true;
              const ovX = Math.min(r.rawX + r.rawW, effDst.right) - Math.max(r.rawX, effDst.left);
              const ovY = Math.min(r.rawY + r.rawH, effDst.bottom) - Math.max(r.rawY, effDst.top);
              if (ovX <= 0 || ovY <= 0) return true;
              return !(ovY >= r.rawH * 0.35 && ovX >= r.rawW * 0.25);
            });

            const rx = sw ? dw / sw : 1;
            const ry = sh ? dh / sh : 1;
            for (const r of srcRuns) {
              if (r.rawX + r.rawW < sx || r.rawX > sx + sw || r.rawY + r.rawH < sy || r.rawY > sy + sh) continue;
              const lx = dx + (r.rawX - sx) * rx;
              const ly = dy + (r.rawY - sy) * ry;
              const lw = r.rawW * rx;
              const lh = r.rawH * ry;
              const rawX = m.a * lx + m.c * ly + m.e;
              const rawY = m.b * lx + m.d * ly + m.f;
              const rawW = lw * scaleX;
              const rawH = lh * scaleY;
              if (effDst && (rawX + rawW <= effDst.left || rawX >= effDst.right || rawY + rawH <= effDst.top || rawY >= effDst.bottom)) {
                continue;
              }
              const baseOff = (r.rawBaseY - r.rawY) * ry * scaleY;
              dstRuns.push({
                text: r.text,
                font: r.font,
                rawX,
                rawY,
                rawBaseY: rawY + (baseOff > 0 ? baseOff : rawH * 0.8),
                rawW,
                rawH,
                fontSize: r.fontSize * ry * scaleY
              });
            }
            canvasWordsMap.set(dst, dstRuns);
            bumpCanvasVersion(dst);
            if (dst.classList && dst.classList.contains('kix-canvas-tile-content')) schedulePublish();
          }
        }
      } catch (_) {}
      return origDrawImage.apply(this, arguments);
    });
  }

  try {
    if (typeof CanvasRenderingContext2D !== 'undefined') {
      patchContextProto(CanvasRenderingContext2D.prototype, true);
    }
  } catch (err) {
    recordErr('patch2d', err);
  }
  try {
    if (typeof OffscreenCanvasRenderingContext2D !== 'undefined') {
      patchContextProto(OffscreenCanvasRenderingContext2D.prototype, false);
    }
  } catch (err) {
    recordErr('patchOffscreen', err);
  }

  function extractModelChunkText() {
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
  }

  function buildVisiblePages() {
    const canvases = Array.from(document.querySelectorAll('canvas.kix-canvas-tile-content'));
    const pages = [];

    for (const canvas of canvases) {
      const rect = canvas.getBoundingClientRect();
      if (!rect || rect.width < 10 || rect.height < 10) continue;

      const runs = ensureFreshCanvas(canvas);
      const ver = canvasVersionMap.get(canvas) || 0;
      const rw = Math.round(rect.width * 2);
      const rh = Math.round(rect.height * 2);
      const cached = canvasLinesCache.get(canvas);
      let lines;
      let linePitch;

      if (cached && cached.ver === ver && cached.rw === rw && cached.rh === rh && cached.cw === canvas.width && cached.ch === canvas.height) {
        lines = cached.lines;
        linePitch = cached.linePitch;
      } else {
        const scaleX = canvas.width ? rect.width / canvas.width : 1;
        const scaleY = canvas.height ? rect.height / canvas.height : 1;

        const cssRuns = [];
        for (const r of runs) {
          if (!r.text) continue;
          const x = r.rawX * scaleX;
          const y = r.rawY * scaleY;
          const w = Math.max(1, r.rawW * scaleX);
          const h = Math.max(8, r.rawH * scaleY);
          const baseY = r.rawBaseY * scaleY;
          if (x < -20 || y < -20 || x > rect.width + 20 || y > rect.height + 20) continue;
          const cssFontSize = r.fontSize * scaleY;
          cssRuns.push({
            text: r.text,
            font: normalizeCssFont(r.font, cssFontSize),
            fontSize: cssFontSize,
            x,
            y,
            w,
            h,
            baseY
          });
        }

        const dedup = [];
        const seen = new Set();
        for (let i = cssRuns.length - 1; i >= 0; i--) {
          const r = cssRuns[i];
          const key = `${Math.round(r.x / 1.5)}:${Math.round(r.baseY / 1.5)}:${r.text}`;
          if (seen.has(key)) continue;
          seen.add(key);
          dedup.push(r);
        }
        dedup.reverse();

        dedup.sort((a, b) => a.baseY - b.baseY || a.x - b.x);
        const clusters = [];
        for (const r of dedup) {
          let cl = null;
          for (let ci = clusters.length - 1; ci >= Math.max(0, clusters.length - 6); ci--) {
            if (Math.abs(clusters[ci].baseY - r.baseY) <= Math.max(5, r.h * 0.45)) {
              cl = clusters[ci];
              break;
            }
          }
          if (!cl) {
            cl = { baseY: r.baseY, runs: [] };
            clusters.push(cl);
          }
          cl.runs.push(r);
        }

        lines = clusters.map(cl => {
          cl.runs.sort((a, b) => a.x - b.x);
          const words = [];
          for (const r of cl.runs) {
            const prev = words[words.length - 1];
            const gap = prev ? r.x - (prev.x + prev.w) : Infinity;
            const baseStitch = Math.min(2.0, Math.max(1.2, (r.fontSize || 15) * 0.11));
            const isHyphenJoin = prev && (prev.text.endsWith('-') || r.text.startsWith('-'));
            const stitchThresh = isHyphenJoin ? Math.max(baseStitch, (r.fontSize || 15) * 0.24) : baseStitch;
            if (prev && gap <= stitchThresh) {
              prev.text += r.text;
              const right = Math.max(prev.x + prev.w, r.x + r.w);
              const bottom = Math.max(prev.y + prev.h, r.y + r.h);
              prev.x = Math.min(prev.x, r.x);
              prev.y = Math.min(prev.y, r.y);
              prev.w = right - prev.x;
              prev.h = bottom - prev.y;
            } else {
              words.push({
                text: r.text,
                x: r.x,
                y: r.y,
                w: r.w,
                h: r.h,
                baseY: r.baseY,
                font: r.font,
                fontSize: r.fontSize
              });
            }
          }
          const minX = Math.min(...words.map(w => w.x));
          const minY = Math.min(...words.map(w => w.y));
          const maxR = Math.max(...words.map(w => w.x + w.w));
          const maxB = Math.max(...words.map(w => w.y + w.h));
          const domFont = pickDominantFont(cl.runs);
          const domFontSize = parseFontSize(domFont) || cl.runs[0]?.fontSize || 15;
          return {
            text: words.map(w => w.text).join(' '),
            font: domFont,
            fontSize: domFontSize,
            x: minX,
            y: minY,
            w: maxR - minX,
            h: maxB - minY,
            baseY: cl.baseY,
            words
          };
        }).filter(l => l.words.length > 0);

        linePitch = 28;
        if (lines.length >= 2) {
          const gaps = [];
          for (let i = 1; i < lines.length; i++) {
            const g = lines[i].baseY - lines[i - 1].baseY;
            if (g > 12 && g < 60) gaps.push(g);
          }
          if (gaps.length) {
            gaps.sort((a, b) => a - b);
            linePitch = gaps[Math.floor(gaps.length / 2)];
          }
        }

        canvasLinesCache.set(canvas, { ver, rw, rh, cw: canvas.width, ch: canvas.height, lines, linePitch });
      }

      if (!canvas.dataset.docmaticaUid) {
        canvas.dataset.docmaticaUid = `dm-c-${nextCanvasUid++}`;
      }

      // Collect canvas-rendered blue selection rectangles for this page tile
      const selMap = window.__DOCMATICA_SEL_MAP__;
      const selectionRects = [];
      if (selMap) {
        const addFromCanvas = (sc) => {
          const rawList = selMap.get(sc);
          if (!rawList || !rawList.length) return;
          const sr = sc.getBoundingClientRect();
          if (!sr || sr.width < 10 || sr.height < 10) return;
          const sx = sc.width ? sr.width / sc.width : 1;
          const sy = sc.height ? sr.height / sc.height : 1;
          const offX = sr.left - rect.left;
          const offY = sr.top - rect.top;
          for (const item of rawList) {
            selectionRects.push({
              x: Math.round((offX + item.rawX * sx) * 10) / 10,
              y: Math.round((offY + item.rawY * sy) * 10) / 10,
              w: Math.round((item.rawW * sx) * 10) / 10,
              h: Math.round((item.rawH * sy) * 10) / 10
            });
          }
        };
        addFromCanvas(canvas);
        const tileRoot = canvas.closest('.kix-page-paginated') || canvas.parentElement;
        if (tileRoot) {
          tileRoot.querySelectorAll('canvas.kix-canvas-tile-selection').forEach(addFromCanvas);
        }
      }

      pages.push({
        uid: canvas.dataset.docmaticaUid,
        tileTopPx: getTileTopPx(canvas),
        screenTop: rect.top,
        width: rect.width,
        height: rect.height,
        linePitch,
        lines,
        selectionRects
      });
    }

    pages.sort((a, b) => a.screenTop - b.screenTop);
    return pages;
  }

  let cachedInitialModelText = '';

  let forceRepaintBusy = false;
  function forceCanvasRepaint() {
    if (forceRepaintBusy) return;
    const ed = document.querySelector('.kix-appview-editor');
    if (!ed) {
      publishSnapshot();
      return;
    }
    forceRepaintBusy = true;
    const origTop = ed.scrollTop;
    const maxScroll = Math.max(0, ed.scrollHeight - ed.clientHeight);
    const jumpDist = Math.max(2400, (ed.clientHeight || 800) * 2.5);
    const distDown = maxScroll - origTop;
    const distUp = origTop;
    const jumpTop = distDown >= distUp
      ? Math.min(maxScroll, origTop + jumpDist)
      : Math.max(0, origTop - jumpDist);
    if (Math.abs(jumpTop - origTop) < 300) {
      window.dispatchEvent(new Event('resize'));
      setTimeout(() => {
        forceRepaintBusy = false;
        publishSnapshot();
      }, 250);
      return;
    }
    ed.scrollTop = jumpTop;
    setTimeout(() => {
      ed.scrollTop = origTop;
      setTimeout(() => {
        forceRepaintBusy = false;
        publishSnapshot();
      }, 360);
    }, 220);
  }

  let modelTextSent = false;

  function emitToOverlay(payload) {
    // Fast single-channel CustomEvent IPC (avoids redundant structured-clone via postMessage every frame)
    try {
      document.dispatchEvent(new CustomEvent('docmatica:snapshot', {
        detail: JSON.stringify(payload)
      }));
    } catch (_) {
      try {
        window.postMessage(payload, '*');
      } catch (_) {}
    }
  }

  let lastPublishedSigByUid = new Map();
  let lastPublishedPageOrder = '';

  function computeLinesSig(lines) {
    let s = '';
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      s += Math.round(l.baseY) + ':' + l.text + '\n';
    }
    return s;
  }

  function publishSnapshot(includeModel = false) {
    lastPublishTs = performance.now();
    markHookDom('data-docmatica-hook', HOOK_VERSION);
    let pages = [];
    let canvasCount = 0;
    try {
      if (!cachedInitialModelText) {
        cachedInitialModelText = extractModelChunkText();
      }
    } catch (err) {
      recordErr('modelChunk', err);
    }
    try {
      canvasCount = document.querySelectorAll('canvas.kix-canvas-tile-content').length;
      pages = buildVisiblePages();
    } catch (err) {
      recordErr('buildPages', err);
    }

    const sendModel = Boolean(cachedInitialModelText && (includeModel || !modelTextSent));
    if (sendModel) modelTextSent = true;

    // Skip redundant snapshots when text content & page geometry are 100% identical (e.g. blue selection drags!)
    const pageOrder = pages.map(p => `${p.uid}:${Math.round(p.width)}x${Math.round(p.height)}:${p.tileTopPx}`).join('|');
    let anyChanged = includeModel || sendModel || pageOrder !== lastPublishedPageOrder;
    const outPages = [];
    const nextSigMap = new Map();
    for (const p of pages) {
      const selSig = p.selectionRects && p.selectionRects.length
        ? p.selectionRects.map(s => `${Math.round(s.x)},${Math.round(s.y)},${Math.round(s.w)},${Math.round(s.h)}`).join(';')
        : '';
      const sig = computeLinesSig(p.lines) + '@@SEL:' + selSig;
      nextSigMap.set(p.uid, sig);
      const prevSig = lastPublishedSigByUid.get(p.uid);
      const prevLinesOnly = prevSig ? prevSig.split('@@SEL:')[0] : null;
      const curLinesOnly = sig.split('@@SEL:')[0];
      if (!includeModel && prevSig === sig) {
        outPages.push({
          uid: p.uid,
          unchanged: true,
          tileTopPx: p.tileTopPx,
          screenTop: p.screenTop,
          width: p.width,
          height: p.height,
          linePitch: p.linePitch,
          selectionRects: p.selectionRects
        });
      } else if (!includeModel && prevLinesOnly === curLinesOnly) {
        // Only selection changed — publish lightweight unchanged-lines page with fresh selectionRects!
        anyChanged = true;
        outPages.push({
          uid: p.uid,
          unchanged: true,
          tileTopPx: p.tileTopPx,
          screenTop: p.screenTop,
          width: p.width,
          height: p.height,
          linePitch: p.linePitch,
          selectionRects: p.selectionRects
        });
      } else {
        anyChanged = true;
        outPages.push(p);
      }
    }
    if (!anyChanged && snapshotSeq > 0) return;
    lastPublishedSigByUid = nextSigMap;
    lastPublishedPageOrder = pageOrder;

    emitToOverlay({
      __docmatica: true,
      type: 'DOCMATICA_CANVAS_SNAPSHOT',
      seq: ++snapshotSeq,
      hookAlive: true,
      fillTextCalls: diagFillTextCalls,
      patchedFillText,
      errors: hookErrors.slice(0, 5),
      canvasCount,
      modelText: sendModel ? cachedInitialModelText : '',
      pages: outPages,
      diag: {
        hookVersion: HOOK_VERSION,
        canvases: canvasCount,
        fillTextCalls: diagFillTextCalls,
        clippedOut: diagClippedOut,
        patchedFillText,
        errors: hookErrors.slice(0, 5)
      },
      ts: Date.now()
    });
  }

  function handleCommand(data) {
    if (!data || !data.__docmatica) return;
    if (data.type === 'DOCMATICA_REQUEST_SNAPSHOT') publishSnapshot(true);
    else if (data.type === 'DOCMATICA_FORCE_REPAINT') forceCanvasRepaint();
  }

  document.addEventListener('docmatica:cmd', (ev) => {
    try {
      const data = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
      handleCommand(data);
    } catch (_) {}
  });

  window.addEventListener('message', (ev) => {
    if (!ev.data || !ev.data.__docmatica) return;
    if (ev.origin && ev.origin !== location.origin) return;
    handleCommand(ev.data);
  });

  // Observe DOM canvas swaps/mounts AND late class additions so newly mounted/classed canvases always publish!
  function bindCanvasDomObserver() {
    if (typeof MutationObserver === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;
    if (root.__dmDomObserved) return;
    root.__dmDomObserved = true;
    new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === 'attributes' && m.target && m.target.tagName === 'CANVAS' && m.target.classList?.contains('kix-canvas-tile-content')) {
          schedulePublish(35);
          return;
        }
        if (m.addedNodes && m.addedNodes.length > 0) {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && !isDocmaticaInternalCanvas(n) && (n.tagName === 'CANVAS' || (n.querySelector && n.querySelector('canvas.kix-canvas-tile-content')))) {
              schedulePublish(35);
              return;
            }
          }
        }
      }
    }).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      markHookDom('data-docmatica-hook', HOOK_VERSION);
      bindCanvasDomObserver();
      setTimeout(publishSnapshot, 400);
    });
  } else {
    markHookDom('data-docmatica-hook', HOOK_VERSION);
    bindCanvasDomObserver();
    setTimeout(publishSnapshot, 120);
  }
  window.addEventListener('load', () => {
    markHookDom('data-docmatica-hook', HOOK_VERSION);
    bindCanvasDomObserver();
    setTimeout(publishSnapshot, 750);
  });

  // Shield DocMatica's Shadow DOM blueprint modal from Google Docs' global capture/bubble
  // keyboard & clipboard interceptors (which otherwise see e.target === #docmatica-root DIV
  // due to Shadow DOM retargeting and steal focus to .docs-texteventtarget-iframe on first Cmd+V).
  const MODAL_SHIELD_EVENTS = ['keydown', 'keypress', 'keyup', 'paste', 'copy', 'cut', 'beforeinput'];
  for (let i = 0; i < MODAL_SHIELD_EVENTS.length; i++) {
    window.addEventListener(MODAL_SHIELD_EVENTS[i], (e) => {
      if (!document.documentElement || !document.documentElement.hasAttribute('data-docmatica-modal-open')) return;
      const host = document.getElementById('docmatica-root');
      if (!host) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
      if (e.target !== host && (!path || path.indexOf(host) === -1)) return;
      // Let Escape and Cmd/Ctrl+Enter reach the modal's own JS handlers (which stopPropagation in bubble phase)
      if (e.type === 'keydown' && (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey)))) return;
      e.stopImmediatePropagation();
    }, true);
  }

  window.__DOCMATICA_HOOK__ = {
    version: HOOK_VERSION,
    publishSnapshot,
    forceCanvasRepaint,
    buildVisiblePages,
    extractModelChunkText,
    getStats: () => ({ fillTextCalls: diagFillTextCalls, clippedOut: diagClippedOut, patchedFillText, errors: hookErrors.slice() })
  };
})();
