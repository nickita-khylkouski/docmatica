/**
 * DocMatica v5 — Zero-Hop Global Canvas-Word Alignment & Paragraph Segmentation Engine
 *
 * Aligns live Google Docs <canvas> word boxes DIRECTLY against target blueprint paragraphs
 * in a single monotonic DP pass — eliminating all probe/re-search drift, off-by-1 character
 * offsets, and duplicate-word confusion (e.g. matching Line 1's "understand" on Line 5).
 */
(function (root) {
  'use strict';

  const STOP_WORDS = new Set([
    'a','an','the','and','or','but','if','then','than','that','this','these','those',
    'to','of','in','on','at','by','for','with','from','as','is','are','was','were',
    'be','been','being','have','has','had','do','does','did','can','could','may',
    'might','must','shall','should','will','would','it','its','we','our','us','they',
    'their','them','he','his','him','she','her','i','my','me','you','your','who',
    'which','what','when','where','why','how','not','no','so','also','just','only',
    'about','into','through','more','most','some','such','there','here','both','each',
    'other','while','however','although','yet','still','even','all','any','very'
  ]);

  function normalizeQuotes(str) {
    return String(str || '')
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
      .replace(/[\u2018\u2019\u2032]/g, "'")
      .replace(/[\u201C\u201D\u2033]/g, '"')
      .replace(/[\u2013\u2014]/g, '-')
      .replace(/--+/g, '-')
      .replace(/\u00A0/g, ' ')
      .replace(/\r\n?/g, '\n');
  }

  // Case-sensitive exact comparison so capitalization differences ("artists" vs "Artists") are caught!
  function normStrict(w) {
    return normalizeQuotes(w).trim();
  }

  function normLoose(w) {
    return normalizeQuotes(w).toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  }

  function normalizeForCompare(str) {
    return normalizeQuotes(str).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function tokenizeWords(str) {
    const out = [];
    const re = /\S+/g;
    let m;
    while ((m = re.exec(String(str || ''))) !== null) {
      out.push({
        raw: m[0],
        strict: normStrict(m[0]),
        loose: normLoose(m[0]),
        start: m.index,
        end: m.index + m[0].length
      });
    }
    return out;
  }

  function contentWordSet(str) {
    const set = new Set();
    for (const w of tokenizeWords(str)) {
      if (w.loose.length >= 4 && !STOP_WORDS.has(w.loose)) set.add(w.loose);
    }
    return set;
  }

  function diceSimilarity(a, b) {
    const na = normalizeForCompare(a);
    const nb = normalizeForCompare(b);
    if (!na && !nb) return 1;
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    if (na.length < 2 || nb.length < 2) return 0;
    const ba = new Map();
    for (let i = 0; i < na.length - 1; i++) {
      const bg = na.slice(i, i + 2);
      ba.set(bg, (ba.get(bg) || 0) + 1);
    }
    const bb = new Map();
    for (let i = 0; i < nb.length - 1; i++) {
      const bg = nb.slice(i, i + 2);
      bb.set(bg, (bb.get(bg) || 0) + 1);
    }
    let overlap = 0;
    for (const [k, v] of ba.entries()) {
      if (bb.has(k)) overlap += Math.min(v, bb.get(k));
    }
    return (2 * overlap) / ((na.length - 1) + (nb.length - 1));
  }

  function paraSimilarity(a, b) {
    const na = normalizeForCompare(a);
    const nb = normalizeForCompare(b);
    if (na === nb) return 1.0;
    if (/^wc\s*:/i.test(na) && /^wc\s*:/i.test(nb)) return 0.98;
    const urlA = (na.match(/https?:\/\/\S+/) || [''])[0].replace(/[.,;]+$/, '');
    const urlB = (nb.match(/https?:\/\/\S+/) || [''])[0].replace(/[.,;]+$/, '');
    if (urlA && urlB) return urlA === urlB ? 0.96 : diceSimilarity(urlA, urlB) * 0.35;
    const sa = contentWordSet(na);
    const sb = contentWordSet(nb);
    let common = 0;
    for (const w of sa) if (sb.has(w)) common++;
    const minSz = Math.min(sa.size, sb.size);
    const union = sa.size + sb.size - common;
    const jaccard = union > 0 ? common / union : 0;
    const contain = minSz > 0 ? common / minSz : 0;
    return 0.42 * diceSimilarity(na, nb) + 0.34 * jaccard + 0.24 * contain;
  }

  function splitParagraphs(rawText) {
    const lines = String(rawText || '').split('\n');
    const paras = [];
    let bodyNum = 0;
    let inSources = false;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let kind = 'body', label = '';
      if (/^sources\s*:?$/i.test(trimmed) || /^works cited$/i.test(trimmed)) {
        inSources = true; kind = 'header'; label = 'Sources';
      } else if (inSources || /^-\s+/.test(trimmed) || /^https?:\/\//i.test(trimmed)) {
        kind = 'source'; label = 'Source';
      } else if (/^wc\s*:/i.test(trimmed)) {
        kind = 'meta'; label = 'Word Count';
      } else if (
        /^(?:#\d+:|\d+:\s+[A-Z])/.test(trimmed) ||
        (trimmed.length < 70 && !/[.!?]\s+[A-Z]/.test(trimmed) && i < 3)
      ) {
        kind = 'header'; label = 'Header';
      } else {
        bodyNum++; label = `Paragraph ${bodyNum}`;
      }
      paras.push({ idx: paras.length, kind, label, text: trimmed });
    }
    return paras;
  }

  /**
   * Segment live visible Google Docs canvas lines into true paragraphs —
   * accurately detecting:
   *  - Double-spaced 0.5-inch first-line indents (like MLA/IB essays with zero extra gap!)
   *  - Centered headers / WC lines
   *  - Vertical blank-line gaps (> 1.38 * linePitch)
   *  - Source bullet items
   *  - Cross-page paragraph continuations (un-indented top line of next page)
   */
  function segmentCanvasLinesIntoParagraphs(flatLines) {
    if (!flatLines || !flatLines.length) return [];

    // Estimate standard body left margin (e.g. 96px on an 816px page), excluding centered #1: title lines
    const wideLefts = flatLines
      .filter(fl => fl.line.w > fl.page.width * 0.42 && !/^(?:#\d+:|\d+:\s+[A-Z])/.test(fl.line.text.trim()))
      .map(fl => fl.line.x)
      .sort((a, b) => a - b);
    const bodyLeftX = wideLefts.length
      ? wideLefts[Math.floor(wideLefts.length * 0.25)]
      : 96;
    const wideRights = flatLines
      .filter(fl => fl.line.w > fl.page.width * 0.42 && !/^(?:#\d+:|\d+:\s+[A-Z])/.test(fl.line.text.trim()))
      .map(fl => fl.line.x + fl.line.w)
      .sort((a, b) => a - b);
    const bodyRightX = wideRights.length
      ? wideRights[Math.floor(wideRights.length * 0.80)]
      : (816 - bodyLeftX);

    const groups = [];
    let cur = null;
    let inSourcesSection = false;
    const seenPageUids = [];

    for (let i = 0; i < flatLines.length; i++) {
      const fl = flatLines[i];
      const line = fl.line;
      const pageW = fl.page.width || 816;
      const pageH = fl.page.height || 1056;
      const linePitch = fl.page.linePitch || 30;
      const txt = line.text.trim();
      if (!seenPageUids.includes(fl.page.uid)) seenPageUids.push(fl.page.uid);
      const pageOrderIdx = seenPageUids.indexOf(fl.page.uid);

      const leftMargin = line.x;
      const rightMargin = pageW - (line.x + line.w);
      const next = i + 1 < flatLines.length ? flatLines[i + 1] : null;
      const nextIsBodyFlushLeft =
        next &&
        next.page.uid === fl.page.uid &&
        (next.line.baseY - line.baseY) <= linePitch * 1.4 &&
        Math.abs(next.line.x - bodyLeftX) <= 16;

      const isRightAligned = leftMargin > pageW * 0.48 && line.w < pageW * 0.45;
      const isSourcesHeader = /^sources\s*:?$/i.test(txt) || /^works cited$/i.test(txt);
      if (isSourcesHeader) inSourcesSection = true;
      const isMeta = /^wc\s*:/i.test(txt) || isSourcesHeader;
      const isTitleStart = /^(?:#\d+:|\d+:\s+[A-Z])/.test(txt);
      const isBullet = /^[-•]\s/.test(txt) || (/^https?:\/\//i.test(txt) && leftMargin < bodyLeftX + 24);

      // Running page headers (on Page 2+) and page-number footers must NOT interrupt a body
      // paragraph that flows continuously across a page break!
      const isRunningPageHeader =
        pageOrderIdx > 0 &&
        line.baseY < 92 &&
        (isRightAligned || /^\d{1,3}$/.test(txt));
      const isPageNumberFooter =
        line.baseY > pageH - 85 &&
        /^\d{1,3}$/.test(txt);
      if (isRunningPageHeader || isPageNumberFooter) {
        groups.push({
          lines: [fl],
          words: [],
          isContinuationTop: false,
          isPageChrome: true,
          bodyLeftX
        });
        continue;
      }

      const prev = cur ? cur.lines[cur.lines.length - 1] : null;

      const isSymmetricCentered =
        !isMeta &&
        !isRightAligned &&
        !inSourcesSection &&
        !nextIsBodyFlushLeft &&
        Math.abs(leftMargin - rightMargin) < 42 &&
        leftMargin > bodyLeftX + 12 &&
        rightMargin > bodyLeftX + 12;

      // A 0.5" indented first line sits ~36-64px right of bodyLeftX and is NOT centered (nor a hanging source indent)
      const isIndented =
        !isMeta &&
        !isTitleStart &&
        !isBullet &&
        !isRightAligned &&
        !isSymmetricCentered &&
        !inSourcesSection &&
        leftMargin >= bodyLeftX + 24 &&
        leftMargin <= bodyLeftX + 76 &&
        (nextIsBodyFlushLeft || Math.abs(leftMargin - rightMargin) > 28);

      const isCentered = isSymmetricCentered || (isTitleStart && leftMargin > bodyLeftX + 12);

      let startNew = false;
      if (!cur) {
        startNew = true;
      } else {
        const samePage = prev && prev.page.uid === fl.page.uid;
        const vGap = samePage ? line.baseY - prev.line.baseY : Infinity;
        const prevTxt = prev ? prev.line.text.trim() : '';
        const prevW = prev ? (prev.page.width || 816) : 816;
        const prevLM = prev ? prev.line.x : 0;
        const prevRM = prev ? prevW - (prev.line.x + prev.line.w) : 0;
        const prevTitleStart = /^(?:#\d+:|\d+:\s+[A-Z])/.test(prevTxt);
        const curIsBodyFlushLeft = samePage && vGap <= linePitch * 1.4 && Math.abs(leftMargin - bodyLeftX) <= 16;
        const prevSymmetricCentered =
          prev &&
          !curIsBodyFlushLeft &&
          !inSourcesSection &&
          !/^wc\s*:/i.test(prevTxt) &&
          Math.abs(prevLM - prevRM) < 42 &&
          prevLM > bodyLeftX + 12 &&
          prevRM > bodyLeftX + 12;
        const prevWasIndented =
          prev &&
          !prevTitleStart &&
          !prevSymmetricCentered &&
          !/^wc\s*:/i.test(prevTxt) &&
          !inSourcesSection &&
          prevLM >= bodyLeftX + 24 &&
          prevLM <= bodyLeftX + 76 &&
          (Math.abs(leftMargin - bodyLeftX) <= 16 || Math.abs(prevLM - prevRM) > 28);
        const prevCentered = prev && !prevWasIndented && (prevSymmetricCentered || (prevTitleStart && prevLM > bodyLeftX + 12));
        const prevRight = prev && prevLM > prevW * 0.48 && prev.line.w < prevW * 0.45;

        if (isMeta || isTitleStart || isBullet || isIndented) {
          startNew = true;
        } else if (isCentered && !prevCentered) {
          startNew = true;
        } else if (!isCentered && (prevCentered || prevRight)) {
          startNew = true;
        } else if (samePage && vGap > linePitch * 1.42) {
          startNew = true;
        } else if (
          samePage &&
          prev &&
          !prevTitleStart &&
          !isCentered &&
          !prevCentered &&
          /[.!?]["'\u201D\u2019]?$/.test(prevTxt) &&
          line.words.length > 0 &&
          (prev.line.x + prev.line.w + 10 + line.words[0].w) < (bodyRightX - 24)
        ) {
          // Hard paragraph break (Enter with zero extra gap & no Tab indent):
          // first word of this line would easily have fit on the previous line!
          startNew = true;
        }
        // Multi-line centered title (#1: Do we gain... / Discuss with reference...) stays together!
        const isTitleContinuation =
          prevTitleStart &&
          !isMeta &&
          !isTitleStart &&
          !isBullet &&
          !isIndented &&
          (isCentered || (leftMargin > bodyLeftX + 76 && rightMargin > bodyLeftX + 40));
        if (
          (isTitleContinuation || (isCentered && prevCentered)) &&
          samePage &&
          vGap <= linePitch * (prevTitleStart ? 1.85 : 1.48) &&
          !isMeta &&
          !isTitleStart &&
          !/^wc\s*:/i.test(prevTxt)
        ) {
          startNew = false;
        }
      }

      if (startNew) {
        const isOnLaterPage = (fl.page.tileTopPx || 0) > 200;
        cur = {
          lines: [fl],
          words: [],
          isContinuationTop: i === 0 && isOnLaterPage && line.baseY <= 170 && !isIndented && !isCentered && !isRightAligned && !isMeta && !isBullet,
          isPageChrome: false,
          bodyLeftX
        };
        groups.push(cur);
      } else {
        cur.lines.push(fl);
      }
    }

    let lastNonChromeIdx = groups.length - 1;
    while (lastNonChromeIdx >= 0 && groups[lastNonChromeIdx].isPageChrome) lastNonChromeIdx--;

    // Flatten exact word boxes per canvas paragraph
    return groups.map((g, gi) => {
      const words = [];
      g.lines.forEach((fl, li) => {
        fl.line.words.forEach((w, wi) => {
          words.push({
            text: w.text,
            strict: normStrict(w.text),
            loose: normLoose(w.text),
            x: w.x,
            y: w.y,
            w: w.w,
            h: w.h,
            fl,
            lineIdxInPara: li,
            wordIdxInLine: wi
          });
        });
      });
      const text = words.map(w => w.text).join(' ');
      const lastLine = g.lines[g.lines.length - 1];
      const endsCleanly = /[.!?]["'\u201D\u2019]?$/.test(text.trim());
      const nearPageBottom = lastLine.line.baseY >= (lastLine.page.height || 1056) - 160;
      return {
        idx: gi,
        text,
        words,
        lines: g.lines,
        isContinuationTop: g.isContinuationTop,
        isPageChrome: !!g.isPageChrome,
        isTruncatedBottom:
          !g.isPageChrome &&
          gi === lastNonChromeIdx &&
          nearPageBottom &&
          !endsCleanly &&
          lastLine.line.w > (lastLine.page.width || 816) * 0.55,
        bodyLeftX
      };
    });
  }

  /**
   * Zero-Hop Global DP Alignment directly between live `canvasWords[]` and `targetParaText`!
   *
   * Returns:
   *  - wordStates[i]: 'matched' | 'wrong' for EVERY canvasWord i
   *  - slotGhosts[slot]: array of target word strings that belong at gap `slot` (0..N)
   *  - stats: { matched, wrong, missing, totalTarget }
   */
  function alignCanvasWordsToTarget(canvasWords, targetParaText, opts = {}) {
    const a = canvasWords;
    const b = tokenizeWords(targetParaText);
    const n = a.length;
    const m = b.length;

    // Global DP: strict exact match = +3, loose punctuation/case match = +2 (still marks punctuation tweak),
    // or prefix match on a word = handled in cursor ghost!
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i].strict === b[j].strict) {
          dp[i][j] = dp[i + 1][j + 1] + 3;
        } else if (a[i].loose && a[i].loose === b[j].loose) {
          dp[i][j] = dp[i + 1][j + 1] + 2;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    const wordStates = new Array(n).fill('wrong');
    const slotGhosts = Array.from({ length: n + 1 }, () => []);
    let matched = 0, wrong = 0, missing = 0;

    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[i].strict === b[j].strict) {
        wordStates[i] = 'matched';
        matched++;
        i++; j++;
      } else if (
        i < n && j < m &&
        a[i].loose && a[i].loose === b[j].loose &&
        dp[i][j] === dp[i + 1][j + 1] + 2
      ) {
        // Same word, minor punctuation difference -> mark wrong & suggest exact punctuated word right at slot i+1
        wordStates[i] = 'wrong';
        wrong++;
        slotGhosts[i + 1].push(b[j].raw);
        missing++;
        i++; j++;
      } else if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) {
        wordStates[i] = 'wrong';
        wrong++;
        i++;
      } else {
        slotGhosts[i].push(b[j].raw);
        missing++;
        j++;
      }
    }

    // If paragraph is visibly truncated at top/bottom of scrolled viewport, suppress off-screen leading/trailing ghosts!
    if (opts.isContinuationTop && slotGhosts[0].length > 0) {
      missing -= slotGhosts[0].length;
      slotGhosts[0] = [];
    }
    if (opts.isTruncatedBottom && slotGhosts[n].length > 0) {
      missing -= slotGhosts[n].length;
      slotGhosts[n] = [];
    }

    // Eliminate awkward 1-word stopword islands (e.g. accidental LCS match on "a" or "of" sandwiched
    // between two replacement spans!) so humans edit natural phrases instead of keeping a lone "a"!
    const TINY_STOP = new Set(['a','an','the','of','to','in','on','at','by','for','or','as','is','be','it']);
    for (let k = 1; k < n - 1; k++) {
      if (wordStates[k] !== 'matched' || !TINY_STOP.has(a[k].loose)) continue;
      if (wordStates[k - 1] !== 'wrong' || wordStates[k + 1] !== 'wrong') continue;
      // Check if BOTH left wrong span and right wrong span have replacement ghosts
      let l = k - 1;
      while (l > 0 && wordStates[l - 1] === 'wrong') l--;
      let r = k + 1;
      while (r + 1 < n && wordStates[r + 1] === 'wrong') r++;
      let leftHasGhost = false, rightHasGhost = false;
      for (let s = l; s <= k; s++) if (slotGhosts[s].length > 0) leftHasGhost = true;
      for (let s = k + 1; s <= r + 1; s++) if (slotGhosts[s].length > 0) rightHasGhost = true;
      if (leftHasGhost && rightHasGhost && (r - l) >= 3) {
        wordStates[k] = 'wrong';
        slotGhosts[k + 1].unshift(a[k].text);
        matched--;
        wrong++;
        missing++;
      }
    }

    // Coalesce contiguous 'wrong' blocks so a single replacement phrase (e.g. "verified data)." or
    // "people. However,") is NEVER split by loose-match mid-phrase ghosts!
    let p = 0;
    while (p < n) {
      if (wordStates[p] !== 'wrong') { p++; continue; }
      let q = p;
      while (q + 1 < n && wordStates[q + 1] === 'wrong') q++;
      const merged = [];
      for (let s = p; s <= q + 1; s++) {
        if (slotGhosts[s].length > 0) {
          merged.push(...slotGhosts[s]);
          slotGhosts[s] = [];
        }
      }
      if (merged.length > 0) {
        slotGhosts[q + 1] = merged;
      }
      p = q + 1;
    }

    return {
      wordStates,
      slotGhosts,
      stats: { matched, wrong, missing: Math.max(0, missing), totalTarget: m }
    };
  }

  /**
   * Extract clean, non-fragmented edit spans from an alignment for UI rendering,
   * passive hover previews, pure-insertion markers, and Next Edit navigation!
   */
  function getEditSpans(canvasPara, alignment) {
    const words = canvasPara.words;
    const { wordStates, slotGhosts } = alignment;
    const n = words.length;
    const spans = [];

    // Pure leading insertion before word 0 (when word 0 is matched)
    if (n > 0 && wordStates[0] === 'matched' && slotGhosts[0].length > 0) {
      spans.push({
        type: 'insert',
        wordStart: -1,
        wordEnd: -1,
        deleteText: '',
        insertWords: [...slotGhosts[0]],
        slot: 0
      });
    } else if (n === 0 && slotGhosts[0].length > 0) {
      spans.push({
        type: 'insert',
        wordStart: -1,
        wordEnd: -1,
        deleteText: '',
        insertWords: [...slotGhosts[0]],
        slot: 0
      });
    }

    let i = 0;
    while (i < n) {
      if (wordStates[i] === 'wrong') {
        let j = i;
        while (j + 1 < n && wordStates[j + 1] === 'wrong') j++;
        const ins = slotGhosts[j + 1] || [];
        spans.push({
          type: ins.length > 0 ? 'replace' : 'delete',
          wordStart: i,
          wordEnd: j,
          deleteText: words.slice(i, j + 1).map(w => w.text).join(' '),
          insertWords: [...ins],
          slot: j + 1
        });
        i = j + 1;
      } else {
        // Matched word: check for a PURE INSERTION right after it (next word is also matched or end of para)
        if (slotGhosts[i + 1].length > 0 && (i + 1 >= n || wordStates[i + 1] === 'matched')) {
          spans.push({
            type: 'insert',
            wordStart: -1,
            wordEnd: -1,
            deleteText: '',
            insertWords: [...slotGhosts[i + 1]],
            slot: i + 1
          });
        }
        i++;
      }
    }
    return spans;
  }

  /**
   * Compute EXACT inline ghost schematic string right at `cursorSlot` using the GLOBAL DP alignment!
   *
   * Because this uses `alignment.slotGhosts` and `alignment.wordStates` from the global DP pass,
   * it can NEVER confuse Line 5's "understand" with Line 1's "understand"!
   *
   * @param {object} canvasPara   - segmented canvas paragraph with `words[]`
   * @param {object} alignment    - result of `alignCanvasWordsToTarget`
   * @param {number} cursorSlot   - gap index 0..N (where cursor sits right after words[cursorSlot-1])
   * @param {string} partialWord  - if cursor is mid-word or touching end of words[cursorSlot-1] with no space
   * @param {boolean} touchedWord - true if cursor is touching right edge of words[cursorSlot-1] (no space yet)
   */
  function getCursorGhostFromAlignment(canvasPara, alignment, cursorSlot, touchedWord) {
    const words = canvasPara.words;
    const { wordStates, slotGhosts } = alignment;
    const n = words.length;
    const slot = Math.max(0, Math.min(n, cursorSlot));

    // Check if the word IMMEDIATELY before cursor is a partial prefix of the next ghost word!
    // e.g. user typed "Do we better under|" -> words[slot-1]="under" ('wrong'), slotGhosts[slot]=["understand", "the", ...]
    let prefixTrim = 0;
    let ghostWords = [];
    let needsLeadingSpace = false;

    // Gather all ghost words in the contiguous non-matched edit region around `slot`!
    // Walk left only across contiguous 'wrong' words if cursor is at the END of a deleted/typed spot,
    // and walk right across any single stray punctuation wrong token (like lone "?" in "Do we better | ?")!
    let leftSlot = slot;
    let rightSlot = slot;

    // Collect ghosts at `slot`
    if (slotGhosts[slot].length > 0) {
      ghostWords = [...slotGhosts[slot]];
    }

    // If `slot` itself is empty, check if cursor is right BEFORE a wrong word that has ghosts right after it
    // (e.g. "Do we better | ?" where "?" is wrong and slotGhosts[slot+1] = ["understand", ...])
    if (ghostWords.length === 0 && slot < n && wordStates[slot] === 'wrong') {
      let r = slot;
      while (r < n && wordStates[r] === 'wrong') {
        r++;
        if (slotGhosts[r].length > 0) {
          ghostWords.push(...slotGhosts[r]);
        }
      }
      rightSlot = r;
    }

    // Check if cursor is right AFTER a wrong word that is a case-exact character-prefix of ghostWords[0]!
    if (slot > 0 && wordStates[slot - 1] === 'wrong' && ghostWords.length > 0) {
      const typed = words[slot - 1].text;
      const expected = ghostWords[0];
      const tNorm = normStrict(typed);
      const eNorm = normStrict(expected);
      if (tNorm.length > 0 && eNorm.startsWith(tNorm) && tNorm.length < eNorm.length) {
        prefixTrim = typed.length;
      }
    }

    // If cursor is touching the right edge of ANY previous word with no prefix overlap (whether matched
    // or a wrong typo word), prepend a visual space so the ghost never visually jams into the word!
    if (touchedWord && prefixTrim === 0 && ghostWords.length > 0 && slot > 0) {
      needsLeadingSpace = true;
    }

    if (ghostWords.length === 0) {
      return { ghostText: '', hasWrongImmediatelyAhead: false, wrongWordsAhead: 0, prefixTrim: 0 };
    }

    // Check if there is an UNDELETED wrong word sitting immediately BEFORE the cursor that is NOT
    // an active typing attempt of `ghostWords[0]` (e.g. user clicked next to "art canIn|" or "case,|"
    // to backspace/delete it -> wait until they delete the red text before showing the blue schematic!).
    let hasUndeletedWrongBehind = false;
    if (slot > 0 && wordStates[slot - 1] === 'wrong' && prefixTrim === 0 && ghostWords.length > 0) {
      const tExact = normStrict(words[slot - 1].text);
      const eExact = normStrict(ghostWords[0]);
      const tLow = tExact.toLowerCase();
      const eLow = eExact.toLowerCase();
      // If user has an existing wrong-case word (e.g. "artists" vs "Artists"), wait for them to delete/fix it!
      const isCaseOnlyOldWord = tLow === eLow && tExact !== eExact;
      let sharedPrefix = 0;
      while (sharedPrefix < tLow.length && sharedPrefix < eLow.length && tLow[sharedPrefix] === eLow[sharedPrefix]) {
        sharedPrefix++;
      }
      const isMidWordTypo = !isCaseOnlyOldWord && sharedPrefix >= 2 && tLow.length <= eLow.length + 2;
      if (!isMidWordTypo) {
        hasUndeletedWrongBehind = true;
      }
    }

    // Count real undeleted wrong words sitting directly AFTER the cursor (ignoring stray punctuation like lone "?")
    let wrongWordsAhead = 0;
    for (let k = slot; k < n && wordStates[k] === 'wrong'; k++) {
      if (words[k].loose.length >= 1) wrongWordsAhead++;
    }

    let text = ghostWords.join(' ');
    if (prefixTrim > 0) text = text.slice(prefixTrim);
    if (needsLeadingSpace && text && !text.startsWith(' ')) text = ' ' + text;

    return {
      ghostText: text,
      hasWrongImmediatelyAhead: wrongWordsAhead >= 1 || hasUndeletedWrongBehind,
      wrongWordsAhead,
      hasUndeletedWrongBehind,
      prefixTrim
    };
  }

  /**
   * Align ALL visible canvas paragraphs directly against the target blueprint!
   */
  function alignVisibleCanvasToBlueprint(flatLines, targetText) {
    const canvasParas = segmentCanvasLinesIntoParagraphs(flatLines);
    const targetParas = splitParagraphs(targetText);

    // Classify each visible canvas paragraph kind so headers ONLY match headers and body ONLY matches body!
    function guessCanvasKind(cp) {
      const t = cp.text.trim();
      if (/^wc\s*:/i.test(t)) return 'meta';
      if (/^sources\s*:?$/i.test(t) || /^works cited$/i.test(t)) return 'header';
      if (/^(?:#\d+:|\d+:\s+[A-Z])/.test(t)) return 'header';
      if (cp.idx === 0 && cp.words.length <= 10 && !/[.!?]$/.test(t)) return 'header';
      if (/^[-•]\s|^https?:\/\//i.test(t)) return 'source';
      return 'body';
    }

    // Match visible canvas paragraphs to target paragraphs respecting kind + strict similarity floor!
    // For bottom-of-page or top-of-page partial paragraphs, also score against the matching prefix/suffix slice!
    const cands = [];
    for (const cp of canvasParas) {
      if (cp.isPageChrome) continue;
      const cpKind = guessCanvasKind(cp);
      const isLastVis = cp.idx === canvasParas.length - 1;
      for (const tp of targetParas) {
        if (cpKind !== tp.kind) continue;
        let sim = paraSimilarity(cp.text, tp.text);
        if (cpKind === 'body' && cp.text.length >= 30 && cp.text.length < tp.text.length * 0.6) {
          if (cp.isContinuationTop) {
            const tail = tp.text.slice(-Math.max(120, Math.round(cp.text.length * 1.45)));
            sim = Math.max(sim, paraSimilarity(cp.text, tail) * 0.96);
          } else if (cp.isTruncatedBottom || isLastVis) {
            const head = tp.text.slice(0, Math.max(120, Math.round(cp.text.length * 1.45)));
            sim = Math.max(sim, paraSimilarity(cp.text, head) * 0.96);
          }
        }
        const minSim = cpKind === 'body' ? 0.34 : 0.25;
        if (sim < minSim) continue;
        cands.push({ ci: cp.idx, ti: tp.idx, sim });
      }
    }
    cands.sort((a, b) => b.sim - a.sim);

    const cpToTp = new Map();
    const usedTp = new Set();
    for (const c of cands) {
      if (cpToTp.has(c.ci) || usedTp.has(c.ti)) continue;
      cpToTp.set(c.ci, { tp: targetParas[c.ti], sim: c.sim });
      usedTp.add(c.ti);
    }

    // Pass 2: Sandwiched / in-progress new paragraph matching!
    // When the user deletes a whole paragraph and starts typing it from scratch ("T", "To", "To appreciate..."),
    // full-paragraph Dice/Jaccard is < 0.34 for the first ~30 words. Match it cleanly to the missing
    // target paragraph in that exact order slot so ghost text never drops out from character #1!
    for (let idx = 0; idx < canvasParas.length; idx++) {
      const cp = canvasParas[idx];
      if (cp.isPageChrome || cpToTp.has(cp.idx)) continue;
      const cpKind = guessCanvasKind(cp);

      let prevTi = -1;
      for (let k = idx - 1; k >= 0; k--) {
        const pm = cpToTp.get(canvasParas[k].idx);
        if (pm) { prevTi = pm.tp.idx; break; }
      }
      let nextTi = targetParas.length;
      for (let k = idx + 1; k < canvasParas.length; k++) {
        const nm = cpToTp.get(canvasParas[k].idx);
        if (nm) { nextTi = nm.tp.idx; break; }
      }
      if (nextTi <= prevTi + 1) continue;

      const slotTps = [];
      for (let ti = prevTi + 1; ti < nextTi; ti++) {
        if (!usedTp.has(ti) && targetParas[ti].kind === cpKind) {
          slotTps.push(targetParas[ti]);
        }
      }
      if (!slotTps.length) continue;

      const cpNorm = normalizeForCompare(cp.text);
      let bestTp = null;
      let bestScore = 0;
      for (const tp of slotTps) {
        const tpNorm = normalizeForCompare(tp.text);
        if (cpNorm.length >= 1 && tpNorm.startsWith(cpNorm)) {
          bestTp = tp; bestScore = 0.99; break;
        }
        const head = tp.text.slice(0, Math.max(80, cp.text.length * 1.8));
        const headSim = paraSimilarity(cp.text, head);
        if (headSim >= 0.28 && headSim > bestScore) {
          bestTp = tp; bestScore = headSim;
        }
      }
      if (!bestTp && slotTps.length === 1 && cpKind === 'body' && cp.words.length <= 4 && nextTi < targetParas.length) {
        bestTp = slotTps[0];
        bestScore = 0.2;
      }
      if (bestTp) {
        cpToTp.set(cp.idx, { tp: bestTp, sim: bestScore });
        usedTp.add(bestTp.idx);
      }
    }

    const alignedParas = canvasParas.map(cp => {
      if (cp.isPageChrome) {
        // Running page headers/footers on Page 2+ are page chrome — leave them untouched (never red-delete!)
        return {
          canvasPara: cp,
          targetPara: null,
          alignment: {
            wordStates: cp.words.map(() => 'matched'),
            slotGhosts: Array.from({ length: cp.words.length + 1 }, () => []),
            stats: { matched: 0, wrong: 0, missing: 0, totalTarget: 0 }
          },
          isDeleteBlock: false
        };
      }
      const m = cpToTp.get(cp.idx);
      if (!m) {
        // Pure unmatched paragraph (e.g. removed URL or removed paragraph -> all words wrong!)
        return {
          canvasPara: cp,
          targetPara: null,
          alignment: {
            wordStates: cp.words.map(() => 'wrong'),
            slotGhosts: Array.from({ length: cp.words.length + 1 }, () => []),
            stats: { matched: 0, wrong: cp.words.length, missing: 0, totalTarget: 0 }
          },
          isDeleteBlock: true
        };
      }
      const alignment = alignCanvasWordsToTarget(cp.words, m.tp.text, {
        isContinuationTop: cp.isContinuationTop,
        isTruncatedBottom: cp.isTruncatedBottom
      });
      return {
        canvasPara: cp,
        targetPara: m.tp,
        alignment,
        isDeleteBlock: false
      };
    });

    // Detect completely missing target paragraphs sandwiched between two visible matched paragraphs
    // or trailing when there is blank space below on the last visible page.
    const missingGaps = [];
    const matchedAps = alignedParas.filter(ap => !ap.isDeleteBlock && ap.targetPara && !ap.canvasPara.isPageChrome);
    for (let i = 0; i + 1 < matchedAps.length; i++) {
      const a = matchedAps[i];
      const b = matchedAps[i + 1];
      if (b.targetPara.idx > a.targetPara.idx + 1) {
        let orderInGap = 0;
        for (let ti = a.targetPara.idx + 1; ti < b.targetPara.idx; ti++) {
          if (usedTp.has(ti)) continue;
          const tp = targetParas[ti];
          if (tp.kind === 'header' && ti === 0) continue;
          missingGaps.push({ targetPara: tp, afterAp: a, beforeAp: b, orderInGap });
          orderInGap++;
        }
      }
    }
    if (matchedAps.length > 0) {
      const lastAp = matchedAps[matchedAps.length - 1];
      const lastFl = lastAp.canvasPara.lines[lastAp.canvasPara.lines.length - 1];
      const hasBlankSpaceBelow = lastFl && lastFl.line.baseY < (lastFl.page.height || 1056) - 220;
      const lastVisiblePageUid = flatLines.length ? flatLines[flatLines.length - 1].page.uid : null;
      const isOnLastVisiblePage = lastFl && lastFl.page.uid === lastVisiblePageUid;
      if (!lastAp.canvasPara.isTruncatedBottom && hasBlankSpaceBelow && isOnLastVisiblePage) {
        const nextTi = lastAp.targetPara.idx + 1;
        if (nextTi < targetParas.length && !usedTp.has(nextTi)) {
          missingGaps.push({ targetPara: targetParas[nextTi], afterAp: lastAp, beforeAp: null, orderInGap: 0 });
        }
      }
    }

    return { alignedParas, targetParas, missingGaps };
  }

  /**
   * Full-doc blueprint builder (used for ✨ Updated View, overall % Built, and Smart Moves).
   */
  function lisIndexSet(arr) {
    const n = arr.length;
    if (!n) return new Set();
    const tails = [], tailIdx = [], prev = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const x = arr[i];
      let lo = 0, hi = tails.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (tails[mid] < x) lo = mid + 1; else hi = mid; }
      tails[lo] = x; tailIdx[lo] = i;
      if (lo > 0) prev[i] = tailIdx[lo - 1];
    }
    const set = new Set();
    let k = tailIdx[tails.length - 1];
    while (k !== -1) { set.add(k); k = prev[k]; }
    return set;
  }

  function buildFullDocBlueprint(currentText, targetText) {
    const curParas = splitParagraphs(currentText);
    const tgtParas = splitParagraphs(targetText);
    const cands = [];
    for (const cp of curParas) {
      for (const tp of tgtParas) {
        if (cp.kind !== tp.kind) continue;
        const sim = paraSimilarity(cp.text, tp.text);
        if (sim < 0.25) continue;
        const posPen = 0.04 * Math.abs(cp.idx / Math.max(1, curParas.length) - tp.idx / Math.max(1, tgtParas.length));
        cands.push({ ci: cp.idx, ti: tp.idx, sim, score: sim - posPen });
      }
    }
    cands.sort((a, b) => b.score - a.score);
    const curToTgt = new Map(), tgtToCur = new Map();
    for (const c of cands) {
      if (curToTgt.has(c.ci) || tgtToCur.has(c.ti)) continue;
      curToTgt.set(c.ci, { ti: c.ti, sim: c.sim });
      tgtToCur.set(c.ti, { ci: c.ci, sim: c.sim });
    }

    const matchedCurOrdered = Array.from(curToTgt.keys()).sort((a, b) => a - b);
    const inOrder = lisIndexSet(matchedCurOrdered.map(ci => curToTgt.get(ci).ti));
    const movedParaSet = new Set();
    for (let k = 0; k < matchedCurOrdered.length; k++) {
      if (!inOrder.has(k)) movedParaSet.add(matchedCurOrdered[k]);
    }

    const moves = Array.from(movedParaSet).map(ci => ({
      fromLabel: curParas[ci].label,
      toLabel: tgtParas[curToTgt.get(ci).ti].label,
      text: curParas[ci].text,
      targetText: tgtParas[curToTgt.get(ci).ti].text
    }));

    const blocks = [];
    let totalMatched = 0, totalTargetWords = 0, totalMissing = 0;
    for (const tp of tgtParas) {
      const m = tgtToCur.get(tp.idx);
      const tgtToks = tokenizeWords(tp.text);
      totalTargetWords += tgtToks.length;
      if (!m) {
        totalMissing += tgtToks.length;
        blocks.push({
          kind: tp.kind, label: tp.label, tgtText: tp.text, status: 'active', isMoved: false,
          updatedTokens: tgtToks.map(t => ({ state: 'ghost', text: t.raw })),
          stats: { matched: 0, totalTarget: tgtToks.length }
        });
        continue;
      }
      const cp = curParas[m.ci];
      const fakeWords = tokenizeWords(cp.text).map(t => ({ text: t.raw, strict: t.strict, loose: t.loose }));
      const al = alignCanvasWordsToTarget(fakeWords, tp.text);
      totalMatched += al.stats.matched;
      totalMissing += al.stats.missing;

      // Build updatedTokens cleanly
      const updatedTokens = [];
      let wi = 0;
      for (let slot = 0; slot <= fakeWords.length; slot++) {
        for (const gw of al.slotGhosts[slot]) updatedTokens.push({ state: 'ghost', text: gw });
        if (slot < fakeWords.length && al.wordStates[slot] === 'matched') {
          updatedTokens.push({ state: 'matched', text: fakeWords[slot].text });
        }
        wi++;
      }
      const isComplete = al.stats.wrong === 0 && al.stats.missing === 0 && !movedParaSet.has(m.ci);
      blocks.push({
        kind: tp.kind, label: tp.label, tgtText: tp.text,
        status: isComplete ? 'complete' : movedParaSet.has(m.ci) ? 'moved' : 'active',
        isMoved: movedParaSet.has(m.ci),
        updatedTokens,
        stats: al.stats
      });
    }

    return {
      blocks,
      moves,
      stats: {
        matched: totalMatched,
        missing: totalMissing,
        totalTargetWords,
        builtPct: totalTargetWords > 0 ? Math.round((totalMatched / totalTargetWords) * 100) : 100
      }
    };
  }

  const api = {
    normalizeQuotes,
    normalizeForCompare,
    tokenizeWords,
    splitParagraphs,
    segmentCanvasLinesIntoParagraphs,
    alignCanvasWordsToTarget,
    getEditSpans,
    getCursorGhostFromAlignment,
    alignVisibleCanvasToBlueprint,
    buildFullDocBlueprint
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DocMaticaEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
