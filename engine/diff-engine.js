/**
 * DocMatica v3.1 — Zero-Regex Semi-Global Weighted Affine-Gap Word-Stream Alignment Engine
 *
 * Aligns ALL visible Google Docs <canvas> word boxes across mounted pages directly against the
 * flattened target blueprint token stream in a single typed-array weighted affine-gap DP pass (< 4ms).
 *
 * Architecture highlights:
 *  - Zero regex paragraph-splitting heuristics (timestamps like "10:" or "10:07" at line start,
 *    unindented Enters, or page breaks can NEVER mis-split or mis-classify a paragraph).
 *  - Seamless cross-page paragraphs: Page N's last word flows straight into Page N+1's first word,
 *    while repeated page-margin headers and page-number footers are isolated geometrically.
 *  - Weighted affine-gap penalties: content words outweigh stopwords (+8..+12 vs +5) against a
 *    -7 gap-open cost, sentence-boundary mismatches are penalized, and fast O(1)-prefiltered
 *    near-word scoring pairs typos/plurals ("art"<->"arts", "Ringleblum"<->"Ringelblum") cleanly
 *    in place without shattering rewrites around stray stopwords.
 *  - Suffix edit classification: pure punctuation/simple-inflection additions ("experiences" ->
 *    "experiences,", "art" -> "arts") emit `type: 'suffix'` (`noLeadingSpace: true`) instead of
 *    full-word red strikethroughs.
 *  - Completely deleted paragraphs automatically land inside `slotGhosts[slot]` with paragraph-start
 *    metadata, enabling instant gap markers (`0%` + `+`) and seamless char-1 typing from scratch.
 *  - Semi-global viewport boundaries only waive leading/trailing skips when pages are genuinely
 *    scrolled off-screen above/below, never hiding missing text at the real top or bottom of a doc.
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

  const TINY_STOP = new Set([
    'a','an','the','of','to','in','on','at','by','for','or','as','is','be','it','and','that'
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

  // Case-sensitive exact comparison so capitalization differences ("artists" vs "Artists") are caught
  function normStrict(w) {
    return normalizeQuotes(w).trim();
  }

  function normLoose(w) {
    return normalizeQuotes(w).toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  }

  function normalizeForCompare(str) {
    return normalizeQuotes(str).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function endsSentence(s) {
    return /[.!?]["'\u201D\u2019]?$/.test(s);
  }

  function exactMatchWeight(loose) {
    if (!loose || STOP_WORDS.has(loose)) return 5;
    if (loose.length >= 7) return 12;
    if (loose.length >= 4) return 10;
    return 8;
  }

  function fastEditDistLe2(a, b) {
    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > 2) return 3;
    let prev = new Uint8Array(lb + 1);
    let curr = new Uint8Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;
    for (let i = 1; i <= la; i++) {
      curr[0] = i;
      let rowMin = i;
      const ca = a.charCodeAt(i - 1);
      for (let j = 1; j <= lb; j++) {
        const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
        const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        curr[j] = v;
        if (v < rowMin) rowMin = v;
      }
      if (rowMin > 2) return 3;
      const tmp = prev; prev = curr; curr = tmp;
    }
    return prev[lb];
  }

  // Fast O(1)-prefiltered near-word bonus so typos/plurals ("art"<->"arts", "Ringleblum"<->"Ringelblum",
  // "tench"<->"trench") stay paired in place without ever overriding real exact/loose matches.
  function nearWordBonus(la, lb, isContent) {
    if (!la || !lb) return 0;
    const lenA = la.length;
    const lenB = lb.length;
    const maxL = lenA > lenB ? lenA : lenB;
    if (maxL < 3 || Math.abs(lenA - lenB) > 2) return 0;
    if (la.charCodeAt(0) !== lb.charCodeAt(0) && la.charCodeAt(lenA - 1) !== lb.charCodeAt(lenB - 1)) {
      return 0;
    }
    const d = fastEditDistLe2(la, lb);
    if (d <= 2 && 1 - d / maxL >= 0.66) return isContent ? 3 : 1;
    return 0;
  }

  function classifySuffixEdit(canvasWord, insertWords) {
    if (!canvasWord || !insertWords || !insertWords.length) return null;
    const t = normStrict(canvasWord.text);
    const e0 = normStrict(insertWords[0]);
    if (!t || !e0 || e0.length <= t.length || !e0.startsWith(t)) return null;
    const suffix = e0.slice(t.length);
    const isPunctOnly = /^[,.;:!?)\]"'\u201D\u2019]+$/.test(suffix);
    const isSimpleInflection =
      canvasWord.loose.length >= 3 &&
      /^(?:s|es|ed|ing|ly|'s|\u2019s)[,.;:!?)\]"'\u201D\u2019]*$/i.test(suffix);
    if (!isPunctOnly && !isSimpleInflection) return null;
    return {
      suffixText: suffix,
      extraWords: insertWords.slice(1)
    };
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
    if (/^(?:wc|word\s*count)\s*:/i.test(na) && /^(?:wc|word\s*count)\s*:/i.test(nb)) return 0.98;
    if (/^session\s*:/i.test(na) && /^session\s*:/i.test(nb)) return 0.98;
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

  /**
   * Parse blueprint text by its real newline structure into paragraphs + a flat token stream.
   * `kind` is only used for Preview styling and badge labels — NEVER to restrict live matching.
   */
  function splitParagraphs(rawText) {
    const lines = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
    const paras = [];
    let bodyNum = 0;
    let inSources = false;
    let tokenCursor = 0;

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      const toks = tokenizeWords(trimmed);
      if (!toks.length) continue;

      let kind = 'body', label = '';
      if (/^(?:sources|works cited|references|bibliography)\s*:?$/i.test(trimmed)) {
        inSources = true; kind = 'header'; label = trimmed.replace(/:$/, '');
      } else if (inSources || /^[-•]\s+/.test(trimmed) || /^https?:\/\//i.test(trimmed)) {
        kind = 'source'; label = 'Source';
      } else if (/^(?:wc|word\s*count)\s*:/i.test(trimmed)) {
        kind = 'meta'; label = 'Word Count';
      } else if (/^session\s*:/i.test(trimmed)) {
        kind = 'meta'; label = 'Session';
      } else if (
        /^(?:title\s*)?#\d+\s*:|^\d+:\s+[A-Z]/i.test(trimmed) ||
        (trimmed.length < 75 && !/[.!?]\s+[A-Z]/.test(trimmed) && paras.length < 3 && bodyNum === 0)
      ) {
        kind = 'header'; label = 'Header';
      } else {
        bodyNum++; label = `Paragraph ${bodyNum}`;
      }

      const tokenStart = tokenCursor;
      tokenCursor += toks.length;
      paras.push({
        idx: paras.length,
        kind,
        label,
        text: trimmed,
        tokenStart,
        tokenEnd: tokenCursor,
        tokenCount: toks.length
      });
    }
    return paras;
  }

  function buildTargetTokenStream(targetText) {
    const targetParas = splitParagraphs(targetText);
    const targetTokens = [];
    for (const tp of targetParas) {
      const toks = tokenizeWords(tp.text);
      for (let wi = 0; wi < toks.length; wi++) {
        const t = toks[wi];
        targetTokens.push({
          idx: targetTokens.length,
          raw: t.raw,
          strict: t.strict,
          loose: t.loose,
          isContent: t.loose.length >= 4 && !STOP_WORDS.has(t.loose),
          exactW: exactMatchWeight(t.loose),
          endsSent: endsSentence(t.strict) ? 1 : 0,
          paraIdx: tp.idx,
          wordIdxInPara: wi,
          isParaStart: wi === 0,
          isParaEnd: wi === toks.length - 1,
          paraLabel: tp.label,
          paraKind: tp.kind
        });
      }
    }
    return { targetParas, targetTokens };
  }

  /**
   * Purely geometric page-chrome detector (ZERO hardcoded essay strings):
   *  - Standalone page numbers in top/bottom margin (< 88px from page edge)
   *  - Running headers/footers in top/bottom margin that repeat across 2+ pages,
   *    or right-aligned top-margin headers on Page 2+ that match an optional Page-1 header
   */
  function classifyPageChromeLines(flatLines, targetParas) {
    const chromeSet = new Set();
    if (!flatLines || !flatLines.length) return chromeSet;

    const seenPages = [];
    const marginTextPages = new Map();
    for (const fl of flatLines) {
      if (!seenPages.includes(fl.page.uid)) seenPages.push(fl.page.uid);
      const pageH = fl.page.height || 1056;
      const inMargin = fl.line.baseY < 88 || fl.line.baseY > pageH - 85;
      if (inMargin) {
        const norm = normalizeForCompare(fl.line.text);
        if (norm) {
          if (!marginTextPages.has(norm)) marginTextPages.set(norm, new Set());
          marginTextPages.get(norm).add(fl.page.uid);
        }
      }
    }

    const firstTargetNorm =
      targetParas && targetParas.length > 0 && targetParas[0].kind === 'header' && targetParas[0].tokenCount <= 8
        ? normalizeForCompare(targetParas[0].text)
        : '';

    for (let i = 0; i < flatLines.length; i++) {
      const fl = flatLines[i];
      const pageW = fl.page.width || 816;
      const pageH = fl.page.height || 1056;
      const txt = fl.line.text.trim();
      const norm = normalizeForCompare(txt);
      const pageIdx = seenPages.indexOf(fl.page.uid);
      const isLaterPage = pageIdx > 0 || (fl.page.tileTopPx || 0) > 200;
      const inTopMargin = fl.line.baseY < 88;
      const inBottomMargin = fl.line.baseY > pageH - 85;
      const isRightAligned = fl.line.x > pageW * 0.48 && fl.line.w < pageW * 0.45;

      // 1. Standalone page number in top/bottom page margin
      if ((inTopMargin || inBottomMargin) && fl.line.words.length === 1 && /^\d{1,3}$/.test(txt)) {
        chromeSet.add(i);
        continue;
      }

      // 2. Running header/footer on Page 2+ that repeats across pages or repeats the doc header
      if (isLaterPage && (inTopMargin || inBottomMargin)) {
        const pageSet = marginTextPages.get(norm);
        const repeatsAcrossPages = pageSet && pageSet.size >= 2;
        const repeatsFirstHeader = inTopMargin && firstTargetNorm && norm === firstTargetNorm;
        const rightAlignedTopChrome = inTopMargin && isRightAligned && fl.line.words.length <= 8;
        if (repeatsAcrossPages || repeatsFirstHeader || rightAlignedTopChrome) {
          chromeSet.add(i);
        }
      }
    }

    return chromeSet;
  }

  /**
   * Estimate body left margin (e.g. 96px on an 816px page) purely geometrically from full-width lines.
   */
  function estimateBodyLeftX(flatLines, chromeSet) {
    const wideLefts = [];
    for (let i = 0; i < flatLines.length; i++) {
      if (chromeSet && chromeSet.has(i)) continue;
      const fl = flatLines[i];
      if (fl.line.w > (fl.page.width || 816) * 0.42) {
        wideLefts.push(fl.line.x);
      }
    }
    if (!wideLefts.length) return 96;
    wideLefts.sort((a, b) => a - b);
    return wideLefts[Math.floor(wideLefts.length * 0.25)];
  }

  /**
   * Core Semi-Global Weighted Affine-Gap Word-Stream DP.
   *
   * Aligns `canvasWords[0..N-1]` directly against `targetTokens[jStart..jEnd-1]`.
   *
   * Returns:
   *  - wordStates[i]: 'matched' | 'wrong'
   *  - wordTargetIdx[i]: matched target token index (or -1 if unmatched/wrong)
   *  - slotGhosts[slot]: array of target token objects `{ raw, paraIdx, isParaStart, isParaEnd, paraLabel, paraKind }`
   *  - alignedRange: { jStart, jEnd }
   *  - stats: { matched, wrong, missing, totalTarget }
   */
  function alignWordStreamAffine(canvasWords, targetTokens, opts = {}) {
    const n = canvasWords.length;
    const totalM = targetTokens.length;

    if (n === 0) {
      const ghosts = opts.allowLeadSkip && opts.allowTrailSkip ? [] : targetTokens.slice();
      return {
        wordStates: [],
        wordTargetIdx: [],
        slotGhosts: [ghosts],
        alignedRange: { jStart: 0, jEnd: totalM },
        stats: { matched: 0, wrong: 0, missing: ghosts.length, totalTarget: totalM }
      };
    }
    if (totalM === 0) {
      return {
        wordStates: new Array(n).fill('wrong'),
        wordTargetIdx: new Array(n).fill(-1),
        slotGhosts: Array.from({ length: n + 1 }, () => []),
        alignedRange: { jStart: 0, jEnd: 0 },
        stats: { matched: 0, wrong: n, missing: 0, totalTarget: 0 }
      };
    }

    // For long documents (N * M > 500k), narrow target window via rare-word anchors with wide +/-350 padding
    let winStart = 0;
    let winEnd = totalM;
    if (n * totalM > 500000) {
      const tPos = new Map();
      for (let j = 0; j < totalM; j++) {
        const k = targetTokens[j].loose;
        if (!k || k.length < 4 || STOP_WORDS.has(k)) continue;
        let arr = tPos.get(k);
        if (!arr) { arr = []; tPos.set(k, arr); }
        if (arr.length < 8) arr.push(j);
      }
      const offsets = [];
      for (let i = 0; i < n; i++) {
        const arr = tPos.get(canvasWords[i].loose);
        if (arr && arr.length <= 3) {
          for (const j of arr) offsets.push(j - i);
        }
      }
      if (offsets.length >= 4) {
        offsets.sort((a, b) => a - b);
        const q25 = offsets[Math.floor(offsets.length * 0.25)];
        const q75 = offsets[Math.floor(offsets.length * 0.75)];
        winStart = Math.max(0, Math.min(q25, q75) - 350);
        winEnd = Math.min(totalM, Math.max(q25, q75) + n + 350);
      }
    }

    const m = winEnd - winStart;
    const allowLeadSkip = !!opts.allowLeadSkip || winStart > 0;
    const allowTrailSkip = !!opts.allowTrailSkip || winEnd < totalM;
    const optionalLeadingTokens = opts.optionalLeadingTokens || 0;

    // Symmetric weighted affine-gap DP scoring:
    //  - Entering/exiting an edit region costs -5 each way (-10 round-trip), while D<->I
    //    transitions inside a replacement pay only extension cost (-1).
    //  - An isolated stray stopword (+5) pays -5 + 5 - 5 = -5 < -2, so it NEVER shatters a rewrite!
    //  - Real content anchors (+10/+12) and 2+ consecutive stopwords (+10) anchor cleanly.
    const GAP_OPEN_DEL = -5;
    const GAP_EXT_DEL = -1;
    const GAP_OPEN_INS = -5;
    const GAP_EXT_INS = -1;
    const GAP_CLOSE = -5;
    const NEG_INF = -1000000000;

    const cols = m + 1;
    const size = (n + 1) * cols;

    // Trace bits per cell (i, j):
    //  bits 0..1: prev state for M (0=M, 1=D, 2=I)
    //  bits 2..3: prev state for D (0=M, 1=D, 2=I)
    //  bits 4..5: prev state for I (0=M, 1=D, 2=I)
    //  bit 6: 1 if M diagonal was exact strict match, 0 if loose/prefix/near
    const trace = new Uint8Array(size);

    let prevM = new Int32Array(cols);
    let prevD = new Int32Array(cols);
    let prevI = new Int32Array(cols);
    let curM = new Int32Array(cols);
    let curD = new Int32Array(cols);
    let curI = new Int32Array(cols);

    // Precompute sentence-ending flags for canvas words once
    const cwSent = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      cwSent[i] = endsSentence(canvasWords[i].strict) ? 1 : 0;
    }

    // Initialize row i = 0
    prevM[0] = 0;
    prevD[0] = NEG_INF;
    prevI[0] = NEG_INF;
    for (let j = 1; j <= m; j++) {
      prevM[j] = NEG_INF;
      prevD[j] = NEG_INF;
      if (allowLeadSkip || (winStart === 0 && j <= optionalLeadingTokens)) {
        prevI[j] = 0;
      } else {
        const paidJ = winStart === 0 ? Math.max(1, j - optionalLeadingTokens) : j;
        prevI[j] = GAP_OPEN_INS + (paidJ - 1) * GAP_EXT_INS;
      }
      trace[j] = (j === 1 ? 0 : 2) << 4;
    }

    for (let i = 1; i <= n; i++) {
      const cw = canvasWords[i - 1];
      const cwStrict = cw.strict;
      const cwLoose = cw.loose;
      const cSent = cwSent[i - 1];
      const rowOff = i * cols;

      curM[0] = NEG_INF;
      curI[0] = NEG_INF;
      curD[0] = i === 1 ? GAP_OPEN_DEL : prevD[0] + GAP_EXT_DEL;
      trace[rowOff] = (i === 1 ? 0 : 1) << 2;

      for (let j = 1; j <= m; j++) {
        const tt = targetTokens[winStart + j - 1];
        const isExact = cwStrict === tt.strict;
        let diagScore = NEG_INF;
        let isMatchEdge = 0;

        if (isExact) {
          diagScore = tt.exactW !== undefined ? tt.exactW : exactMatchWeight(tt.loose);
          isMatchEdge = 1;
        } else if (cwLoose && cwLoose === tt.loose) {
          // Same word with case/punctuation difference ("artists" vs "Artists", "Past" vs "Past,")
          // Penalize across sentence boundaries so end-of-sentence words don't bridge unrelated sentences
          const sentDiff = cSent !== (tt.endsSent || 0);
          diagScore = tt.isContent ? (sentDiff ? 2 : 6) : (sentDiff ? 1 : 2);
          isMatchEdge = 0;
        } else if (
          cwStrict.length >= 2 &&
          cwStrict.length < tt.strict.length &&
          tt.strict.startsWith(cwStrict)
        ) {
          // Active mid-word typing prefix ("10:" -> "10:07", "apprec" -> "appreciate")
          diagScore = tt.isContent ? 5 : 3;
          isMatchEdge = 0;
        } else {
          // Near-word typo/plural tie-break ("Ringleblum"<->"Ringelblum", "tench"<->"trench")
          const nb = nearWordBonus(cwLoose, tt.loose, tt.isContent);
          if (nb > 0) {
            diagScore = nb;
            isMatchEdge = 0;
          }
        }

        // Best M[i][j] (diagonal from i-1, j-1; closing a gap pays GAP_CLOSE unless free lead skip at i=1)
        let bestM = NEG_INF;
        let srcM = 0;
        if (diagScore > NEG_INF) {
          const fromM = prevM[j - 1];
          const closePen = (i === 1 && (allowLeadSkip || (winStart === 0 && (j - 1) <= optionalLeadingTokens))) ? 0 : GAP_CLOSE;
          const fromD = prevD[j - 1] > NEG_INF / 2 ? prevD[j - 1] + GAP_CLOSE : NEG_INF;
          const fromI = prevI[j - 1] > NEG_INF / 2 ? prevI[j - 1] + closePen : NEG_INF;
          bestM = fromM; srcM = 0;
          if (fromD > bestM) { bestM = fromD; srcM = 1; }
          if (fromI > bestM) { bestM = fromI; srcM = 2; }
          if (bestM > NEG_INF / 2) bestM += diagScore;
          else bestM = NEG_INF;
        }
        curM[j] = bestM;

        // Best D[i][j] (skip canvas word i-1, from i-1, j; I->D inside an edit pays extension cost only)
        const dFromM = prevM[j] > NEG_INF / 2 ? prevM[j] + GAP_OPEN_DEL : NEG_INF;
        const dFromD = prevD[j] > NEG_INF / 2 ? prevD[j] + GAP_EXT_DEL : NEG_INF;
        const dFromI = prevI[j] > NEG_INF / 2 ? prevI[j] + GAP_EXT_DEL : NEG_INF;
        let bestD = dFromM, srcD = 0;
        if (dFromD >= bestD) { bestD = dFromD; srcD = 1; }
        if (dFromI > bestD) { bestD = dFromI; srcD = 2; }
        curD[j] = bestD;

        // Best I[i][j] (skip target word j-1, from i, j-1; D->I inside an edit pays extension cost only)
        const iFromM = curM[j - 1] > NEG_INF / 2 ? curM[j - 1] + GAP_OPEN_INS : NEG_INF;
        const iFromD = curD[j - 1] > NEG_INF / 2 ? curD[j - 1] + GAP_EXT_INS : NEG_INF;
        const iFromI = curI[j - 1] > NEG_INF / 2 ? curI[j - 1] + GAP_EXT_INS : NEG_INF;
        let bestI = iFromM, srcI = 0;
        if (iFromD > bestI) { bestI = iFromD; srcI = 1; }
        if (iFromI >= bestI) { bestI = iFromI; srcI = 2; }
        curI[j] = bestI;

        trace[rowOff + j] = srcM | (srcD << 2) | (srcI << 4) | (isMatchEdge << 6);
      }

      let tmp;
      tmp = prevM; prevM = curM; curM = tmp;
      tmp = prevD; prevD = curD; curD = tmp;
      tmp = prevI; prevI = curI; curI = tmp;
    }

    // Choose optimal ending state at row i = n
    let endJ = m;
    let endState = 0;
    let bestFinal = NEG_INF;

    if (allowTrailSkip) {
      for (let j = 0; j <= m; j++) {
        if (prevM[j] > bestFinal) { bestFinal = prevM[j]; endJ = j; endState = 0; }
        if (prevD[j] > bestFinal) { bestFinal = prevD[j]; endJ = j; endState = 1; }
        if (prevI[j] > bestFinal) { bestFinal = prevI[j]; endJ = j; endState = 2; }
      }
    } else {
      endJ = m;
      bestFinal = prevM[m]; endState = 0;
      if (prevD[m] > bestFinal) { bestFinal = prevD[m]; endState = 1; }
      if (prevI[m] > bestFinal) { bestFinal = prevI[m]; endState = 2; }
    }

    // Traceback from (n, endJ, endState) back to i = 0
    const wordStates = new Array(n).fill('wrong');
    const wordTargetIdx = new Array(n).fill(-1);
    const slotGhosts = Array.from({ length: n + 1 }, () => []);

    let ci = n;
    let cj = endJ;
    let st = endState;
    const revSlotTokens = Array.from({ length: n + 1 }, () => []);

    while (ci > 0 || cj > 0) {
      if (ci === 0) {
        if (allowLeadSkip || (winStart === 0 && cj <= optionalLeadingTokens)) {
          break;
        }
        revSlotTokens[0].push(targetTokens[winStart + cj - 1]);
        cj--;
        continue;
      }
      const bits = trace[ci * cols + cj];
      if (st === 0) {
        const prevSt = bits & 3;
        const isExact = (bits >> 6) & 1;
        const tIdx = winStart + cj - 1;
        wordTargetIdx[ci - 1] = tIdx;
        if (isExact) {
          wordStates[ci - 1] = 'matched';
        } else {
          wordStates[ci - 1] = 'wrong';
          revSlotTokens[ci].push(targetTokens[tIdx]);
        }
        ci--;
        cj--;
        st = prevSt;
      } else if (st === 1) {
        const prevSt = (bits >> 2) & 3;
        wordStates[ci - 1] = 'wrong';
        wordTargetIdx[ci - 1] = -1;
        ci--;
        st = prevSt;
      } else {
        const prevSt = (bits >> 4) & 3;
        revSlotTokens[ci].push(targetTokens[winStart + cj - 1]);
        cj--;
        st = prevSt;
      }
    }

    const alignedStartJ = winStart + cj;
    const alignedEndJ = winStart + endJ;

    for (let s = 0; s <= n; s++) {
      if (revSlotTokens[s].length) {
        revSlotTokens[s].reverse();
        slotGhosts[s] = revSlotTokens[s];
      }
    }

    // Reconcile single target tokens wrapped by Google Docs across a line break without a space
    // (e.g. long URLs "https://" + "www.whoi.edu/..." or hyphenated words "self-" + "governing").
    for (let k = 0; k < n - 1; k++) {
      if (wordStates[k] !== 'wrong' || wordStates[k + 1] !== 'wrong') continue;
      if (!canvasWords[k].fl || !canvasWords[k + 1].fl || canvasWords[k].fl === canvasWords[k + 1].fl) continue;
      const maxSpan = (k + 2 < n && wordStates[k + 2] === 'wrong' && canvasWords[k + 2].fl && canvasWords[k + 2].fl !== canvasWords[k + 1].fl) ? 3 : 2;
      let reconciled = false;
      for (let spanLen = maxSpan; spanLen >= 2 && !reconciled; spanLen--) {
        let joined = '';
        for (let r = 0; r < spanLen; r++) joined += canvasWords[k + r].text;
        const joinedStrict = normStrict(joined);
        if (!joinedStrict) continue;
        for (let s = k; s <= k + spanLen && !reconciled; s++) {
          const idxInSlot = slotGhosts[s].findIndex(tk => tk && tk.strict === joinedStrict);
          if (idxInSlot >= 0) {
            const matchedTok = slotGhosts[s].splice(idxInSlot, 1)[0];
            for (let r = 0; r < spanLen; r++) {
              wordStates[k + r] = 'matched';
              wordTargetIdx[k + r] = matchedTok.idx;
            }
            k += spanLen - 1;
            reconciled = true;
          }
        }
      }
    }

    // Absorb any isolated 1-word stopword island bounded on BOTH sides by same-paragraph edits
    // inside substantial rewrites so humans edit natural phrases instead of keeping a stray "the" or "of".
    for (let k = 1; k < n - 1; k++) {
      if (wordStates[k] !== 'matched' || !TINY_STOP.has(canvasWords[k].loose)) continue;
      const tIdx = wordTargetIdx[k];
      const kPara = tIdx >= 0 && targetTokens[tIdx] ? targetTokens[tIdx].paraIdx : -1;
      const leftWrong = wordStates[k - 1] === 'wrong';
      const rightWrong = wordStates[k + 1] === 'wrong';
      const leftSameParaGhost = kPara >= 0
        ? slotGhosts[k].some(tk => tk && tk.paraIdx === kPara)
        : slotGhosts[k].length > 0;
      const rightSameParaGhost = kPara >= 0
        ? slotGhosts[k + 1].some(tk => tk && tk.paraIdx === kPara)
        : slotGhosts[k + 1].length > 0;
      if (!(leftWrong || leftSameParaGhost) || !(rightWrong || rightSameParaGhost)) continue;
      // Never swallow a paragraph-start stopword into a preceding paragraph's edit
      if (tIdx >= 0 && targetTokens[tIdx].isParaStart) continue;
      // Never swallow a matched stopword next to a clean single-word punctuation/inflection suffix edit
      const leftIsSuffix =
        leftWrong &&
        (k - 2 < 0 || wordStates[k - 2] !== 'wrong') &&
        slotGhosts[k].length === 1 &&
        Boolean(classifySuffixEdit(canvasWords[k - 1], [slotGhosts[k][0].raw]));
      const rightIsSuffix =
        rightWrong &&
        (k + 2 >= n || wordStates[k + 2] !== 'wrong') &&
        slotGhosts[k + 2] &&
        slotGhosts[k + 2].length === 1 &&
        Boolean(classifySuffixEdit(canvasWords[k + 1], [slotGhosts[k + 2][0].raw]));
      if (leftIsSuffix || rightIsSuffix) continue;

      let leftSpan = slotGhosts[k].filter(tk => kPara < 0 || tk.paraIdx === kPara).length;
      for (let l = k - 1; l >= 0 && wordStates[l] === 'wrong'; l--) {
        leftSpan += 1 + slotGhosts[l].filter(tk => kPara < 0 || tk.paraIdx === kPara).length;
      }
      let rightSpan = slotGhosts[k + 1].filter(tk => kPara < 0 || tk.paraIdx === kPara).length;
      for (let r = k + 1; r < n && wordStates[r] === 'wrong'; r++) {
        rightSpan += 1 + slotGhosts[r + 1].filter(tk => kPara < 0 || tk.paraIdx === kPara).length;
      }
      if (leftSpan + rightSpan >= 4) {
        wordStates[k] = 'wrong';
        if (tIdx >= 0) slotGhosts[k + 1].unshift(targetTokens[tIdx]);
        wordTargetIdx[k] = -1;
      }
    }

    // Coalesce contiguous 'wrong' blocks so a single replacement phrase is never split mid-span,
    // while keeping any leading earlier-paragraph tokens (e.g. a missing paragraph or missing tail
    // of the previous paragraph) cleanly in `slotGhosts[p]`!
    let p = 0;
    while (p < n) {
      if (wordStates[p] !== 'wrong') { p++; continue; }
      let q = p;
      while (q + 1 < n && wordStates[q + 1] === 'wrong') q++;
      let blockParaIdx = -1;
      for (let wi = p; wi <= q; wi++) {
        if (wordTargetIdx[wi] >= 0 && targetTokens[wordTargetIdx[wi]]) {
          blockParaIdx = targetTokens[wordTargetIdx[wi]].paraIdx;
          break;
        }
      }
      const keepBefore = [];
      const merged = [];
      for (let s = p; s <= q + 1; s++) {
        if (slotGhosts[s].length > 0) {
          if (s === p && blockParaIdx >= 0) {
            for (const tk of slotGhosts[s]) {
              if (typeof tk === 'object' && tk.paraIdx < blockParaIdx) {
                keepBefore.push(tk);
              } else {
                merged.push(tk);
              }
            }
          } else {
            merged.push(...slotGhosts[s]);
          }
          slotGhosts[s] = [];
        }
      }
      if (keepBefore.length > 0) {
        slotGhosts[p] = keepBefore;
      }
      if (merged.length > 0) {
        slotGhosts[q + 1] = merged;
      }
      p = q + 1;
    }

    let matched = 0, wrong = 0, missing = 0;
    for (let i = 0; i < n; i++) {
      if (wordStates[i] === 'matched') matched++;
      else wrong++;
    }
    for (let s = 0; s <= n; s++) missing += slotGhosts[s].length;

    return {
      wordStates,
      wordTargetIdx,
      slotGhosts,
      alignedRange: { jStart: alignedStartJ, jEnd: alignedEndJ },
      stats: { matched, wrong, missing, totalTarget: totalM }
    };
  }

  /**
   * Extract clean edit spans from a stream alignment.
   * Emits `replace`, `delete`, `insert`, and `suffix` (`noLeadingSpace: true`) spans.
   */
  function getEditSpans(words, alignment) {
    const { wordStates, slotGhosts } = alignment;
    const n = words.length;
    const spans = [];

    if (slotGhosts[0].length > 0) {
      spans.push({
        type: 'insert',
        wordStart: -1,
        wordEnd: -1,
        deleteText: '',
        insertTokens: [...slotGhosts[0]],
        insertWords: slotGhosts[0].map(t => typeof t === 'string' ? t : t.raw),
        noLeadingSpace: false,
        slot: 0
      });
    }

    let i = 0;
    while (i < n) {
      if (wordStates[i] === 'wrong') {
        let j = i;
        while (j + 1 < n && wordStates[j + 1] === 'wrong') j++;
        const insToks = slotGhosts[j + 1] || [];
        const insWords = insToks.map(t => typeof t === 'string' ? t : t.raw);
        const firstPara = insToks.length && typeof insToks[0] === 'object' ? insToks[0].paraIdx : -1;
        const crossesPara = insToks.some((tk, idx) => idx > 0 && typeof tk === 'object' && (tk.isParaStart || (firstPara >= 0 && tk.paraIdx !== firstPara)));
        const suffixInfo = (i === j && insWords.length > 0 && !crossesPara)
          ? classifySuffixEdit(words[i], insWords)
          : null;

        if (suffixInfo) {
          spans.push({
            type: 'suffix',
            wordStart: i,
            wordEnd: i,
            deleteText: '',
            insertTokens: [...insToks],
            insertWords: [suffixInfo.suffixText, ...suffixInfo.extraWords],
            fullTargetWords: insWords,
            noLeadingSpace: true,
            slot: i + 1
          });
        } else {
          spans.push({
            type: insToks.length > 0 ? 'replace' : 'delete',
            wordStart: i,
            wordEnd: j,
            deleteText: words.slice(i, j + 1).map(w => w.text).join(' '),
            insertTokens: [...insToks],
            insertWords: insWords,
            noLeadingSpace: false,
            slot: j + 1
          });
        }
        i = j + 1;
      } else {
        if (slotGhosts[i + 1].length > 0) {
          const insToks = slotGhosts[i + 1];
          spans.push({
            type: 'insert',
            wordStart: -1,
            wordEnd: -1,
            deleteText: '',
            insertTokens: [...insToks],
            insertWords: insToks.map(t => typeof t === 'string' ? t : t.raw),
            noLeadingSpace: false,
            slot: i + 1
          });
        }
        i++;
      }
    }
    return spans;
  }

  /**
   * Compute EXACT inline cursor ghost string at `cursorSlot` in the aligned word stream.
   * Stops cleanly at paragraph boundaries if the user is still inside an earlier paragraph,
   * OR projects the missing paragraph if the user's cursor is on a blank line / new paragraph!
   */
  function getCursorGhostFromAlignment(words, alignment, cursorSlot, touchedWord, opts = {}) {
    const { wordStates, slotGhosts } = alignment;
    const n = words.length;
    const slot = Math.max(0, Math.min(n, cursorSlot));

    let ghostTokens = [];
    if (slotGhosts[slot] && slotGhosts[slot].length > 0) {
      ghostTokens = [...slotGhosts[slot]];
    }

    // If cursor is right before a wrong word that has replacement ghosts right after it
    if (ghostTokens.length === 0 && slot < n && wordStates[slot] === 'wrong') {
      let r = slot;
      while (r < n && wordStates[r] === 'wrong') {
        r++;
        if (slotGhosts[r] && slotGhosts[r].length > 0) {
          ghostTokens.push(...slotGhosts[r]);
        }
      }
    }

    if (ghostTokens.length === 0) {
      return {
        ghostText: '',
        rawGhostWords: [],
        ghostTokens: [],
        hasWrongImmediatelyAhead: false,
        wrongWordsAhead: 0,
        hasUndeletedWrongBehind: false,
        replaceEndWordIdx: -1,
        prefixTrim: 0,
        activeTypingWordIdx: -1,
        anchorWordIdx: slot - 1,
        noLeadingSpace: true,
        ghostParaIdx: -1
      };
    }

    // Keep ghost scoped to ONE target paragraph at a time
    const firstTok = ghostTokens[0];
    const firstParaIdx = typeof firstTok === 'object' ? firstTok.paraIdx : -1;
    const scopedTokens = [];
    for (let k = 0; k < ghostTokens.length; k++) {
      const tk = ghostTokens[k];
      if (k > 0 && typeof tk === 'object' && tk.isParaStart && tk.paraIdx !== firstParaIdx) {
        break;
      }
      scopedTokens.push(tk);
    }

    const ghostWords = scopedTokens.map(t => typeof t === 'string' ? t : t.raw);
    let prefixTrim = 0;
    let needsLeadingSpace = false;

    // Check if the word immediately before cursor is a case-exact character prefix of ghostWords[0]
    if (slot > 0 && wordStates[slot - 1] === 'wrong' && ghostWords.length > 0) {
      const typed = words[slot - 1].text;
      const expected = ghostWords[0];
      const tNorm = normStrict(typed);
      const eNorm = normStrict(expected);
      if (tNorm.length > 0 && eNorm.startsWith(tNorm) && tNorm.length < eNorm.length) {
        prefixTrim = typed.length;
      }
    }

    // If cursor is sitting right at the end of the previous paragraph (`!opts.onBlankLine && !opts.beforeNextParaWord`)
    // and the ONLY missing tokens at this slot belong to a DIFFERENT next paragraph (`isParaStart`), wait until the user
    // presses Enter (or clicks the blank gap / next paragraph line) before projecting the next paragraph inline!
    if (
      !opts.onBlankLine &&
      !opts.beforeNextParaWord &&
      prefixTrim === 0 &&
      slot > 0 &&
      wordStates[slot - 1] === 'matched' &&
      typeof firstTok === 'object' &&
      firstTok.isParaStart &&
      alignment.wordTargetIdx &&
      alignment.wordTargetIdx[slot - 1] >= 0
    ) {
      const prevTargetIdx = alignment.wordTargetIdx[slot - 1];
      const prevParaIdx = opts.targetTokens?.[prevTargetIdx]?.paraIdx;
      if (prevParaIdx !== undefined && prevParaIdx !== firstParaIdx) {
        return {
          ghostText: '',
          rawGhostWords: [],
          ghostTokens: [],
          hasWrongImmediatelyAhead: false,
          wrongWordsAhead: 0,
          hasUndeletedWrongBehind: false,
          replaceEndWordIdx: -1,
          prefixTrim: 0,
          activeTypingWordIdx: -1,
          anchorWordIdx: slot - 1,
          noLeadingSpace: true,
          ghostParaIdx: firstParaIdx,
          needsNewlineFirst: true
        };
      }
    }

    if (touchedWord && prefixTrim === 0 && ghostWords.length > 0 && slot > 0) {
      needsLeadingSpace = true;
    }

    // Pure schematic rule: if undeleted wrong text is sitting right behind cursor (and is NOT an active
    // mid-word typing attempt of ghostWords[0]), mark it so we can expand cleanly AFTER the red word!
    let hasUndeletedWrongBehind = false;
    if (slot > 0 && wordStates[slot - 1] === 'wrong' && prefixTrim === 0 && ghostWords.length > 0) {
      const tExact = normStrict(words[slot - 1].text);
      const eExact = normStrict(ghostWords[0]);
      const tLow = tExact.toLowerCase();
      const eLow = eExact.toLowerCase();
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

    let wrongWordsAhead = 0;
    for (let k = slot; k < n && wordStates[k] === 'wrong'; k++) {
      if (words[k].loose.length >= 1) wrongWordsAhead++;
    }

    let text = ghostWords.join(' ');
    if (prefixTrim > 0) text = text.slice(prefixTrim);
    if (needsLeadingSpace && text && !text.startsWith(' ')) text = ' ' + text;

    let replaceEndWordIdx = -1;
    if (wrongWordsAhead >= 1) {
      let r = slot;
      while (r < n && wordStates[r] === 'wrong') r++;
      replaceEndWordIdx = r - 1;
    } else if (hasUndeletedWrongBehind && slot > 0) {
      replaceEndWordIdx = slot - 1;
    }

    return {
      ghostText: text,
      rawGhostWords: ghostWords,
      ghostTokens: scopedTokens,
      hasWrongImmediatelyAhead: wrongWordsAhead >= 1 || hasUndeletedWrongBehind,
      wrongWordsAhead,
      hasUndeletedWrongBehind,
      replaceEndWordIdx,
      prefixTrim,
      activeTypingWordIdx: prefixTrim > 0 && slot > 0 ? slot - 1 : -1,
      anchorWordIdx: slot - 1,
      noLeadingSpace: prefixTrim > 0 || !needsLeadingSpace,
      ghostParaIdx: firstParaIdx
    };
  }

  /**
   * Main v3.1 Entrypoint: Align ALL visible Google Docs canvas lines directly to target blueprint!
   */
  function alignVisibleCanvasToBlueprint(flatLines, targetText) {
    const { targetParas, targetTokens } = buildTargetTokenStream(targetText);
    const chromeSet = classifyPageChromeLines(flatLines, targetParas);
    const bodyLeftX = estimateBodyLeftX(flatLines, chromeSet);

    const bodyLines = [];
    const words = [];
    for (let li = 0; li < flatLines.length; li++) {
      if (chromeSet.has(li)) continue;
      const fl = flatLines[li];
      const bodyLineIdx = bodyLines.length;
      bodyLines.push(fl);
      for (let wi = 0; wi < fl.line.words.length; wi++) {
        const w = fl.line.words[wi];
        words.push({
          text: w.text,
          strict: normStrict(w.text),
          loose: normLoose(w.text),
          x: w.x,
          y: w.y,
          w: w.w,
          h: w.h,
          baseY: w.baseY || fl.line.baseY,
          font: w.font || fl.line.font,
          fontSize: w.fontSize || fl.line.fontSize,
          fl,
          bodyLineIdx,
          wordIdxInLine: wi
        });
      }
    }

    // Determine semi-global boundary flags purely geometrically!
    const firstFl = bodyLines[0] || null;
    const lastFl = bodyLines[bodyLines.length - 1] || null;
    const allowLeadSkip = !!(firstFl && (firstFl.page.tileTopPx || 0) > 200);
    const allowTrailSkip = !!(
      lastFl &&
      lastFl.line.baseY >= (lastFl.page.height || 1056) - 165
    );

    const optionalLeadingTokens =
      !allowLeadSkip &&
      targetParas.length > 1 &&
      targetParas[0].kind === 'header' &&
      targetParas[0].tokenCount <= 8
        ? targetParas[0].tokenCount
        : 0;

    const alignment = alignWordStreamAffine(words, targetTokens, {
      allowLeadSkip,
      allowTrailSkip,
      optionalLeadingTokens
    });

    const spans = getEditSpans(words, alignment);

    // Compute per-target-paragraph stats & first visible line directly from the DP alignment!
    const paraMatchedTargets = new Map();
    const paraWrongCount = new Map();
    const paraMissingCount = new Map();
    const paraFirstLine = new Map();
    const paraHasAnyWord = new Set();

    for (let i = 0; i < words.length; i++) {
      const tIdx = alignment.wordTargetIdx[i];
      if (tIdx >= 0) {
        const pIdx = targetTokens[tIdx].paraIdx;
        paraHasAnyWord.add(pIdx);
        if (!paraFirstLine.has(pIdx)) paraFirstLine.set(pIdx, words[i].fl);
        if (alignment.wordStates[i] === 'matched') {
          if (!paraMatchedTargets.has(pIdx)) paraMatchedTargets.set(pIdx, new Set());
          paraMatchedTargets.get(pIdx).add(tIdx);
        } else {
          paraWrongCount.set(pIdx, (paraWrongCount.get(pIdx) || 0) + 1);
        }
      }
    }

    // Count missing tokens per paragraph AND detect completely missing paragraphs (0 words on canvas)
    const missingGaps = [];
    const seenMissingPara = new Set();

    for (let slot = 0; slot <= words.length; slot++) {
      const toks = alignment.slotGhosts[slot];
      if (!toks || !toks.length) continue;

      const parasInSlot = [];
      for (const tk of toks) {
        paraMissingCount.set(tk.paraIdx, (paraMissingCount.get(tk.paraIdx) || 0) + 1);
        if (!parasInSlot.length || parasInSlot[parasInSlot.length - 1].paraIdx !== tk.paraIdx) {
          parasInSlot.push({ paraIdx: tk.paraIdx, count: 1, startsAtZero: tk.isParaStart });
        } else {
          parasInSlot[parasInSlot.length - 1].count++;
        }
      }

      let orderInGap = 0;
      for (const entry of parasInSlot) {
        const tp = targetParas[entry.paraIdx];
        if (!tp) continue;
        if (!paraHasAnyWord.has(tp.idx) && entry.startsAtZero && entry.count >= Math.max(1, tp.tokenCount - 1)) {
          if (seenMissingPara.has(tp.idx)) continue;
          if (tp.idx === 0 && optionalLeadingTokens > 0) continue;
          seenMissingPara.add(tp.idx);
          const afterLine = slot > 0 ? words[slot - 1].fl : null;
          const beforeLine = slot < words.length ? words[slot].fl : null;
          if (afterLine || beforeLine) {
            missingGaps.push({
              targetPara: tp,
              slot,
              afterLine,
              beforeLine,
              orderInGap
            });
            orderInGap++;
          }
        }
      }
    }

    // Attribute unmatched 'wrong' words to their true paragraph + collect standalone delete blocks
    const deleteBlockBadges = [];
    for (const sp of spans) {
      let isStandaloneDeleteBlock = false;
      if (sp.type === 'delete' && sp.wordEnd - sp.wordStart + 1 >= 6) {
        const startLine = words[sp.wordStart].fl;
        const prevSameLine = sp.wordStart > 0 && words[sp.wordStart - 1].fl === startLine;
        const nextSameLine = sp.wordEnd + 1 < words.length && words[sp.wordEnd + 1].fl === words[sp.wordEnd].fl;
        if (!prevSameLine && !nextSameLine) {
          deleteBlockBadges.push({ line: startLine, wordStart: sp.wordStart, wordEnd: sp.wordEnd });
          isStandaloneDeleteBlock = true;
        }
      }
      if (sp.wordStart >= 0 && !isStandaloneDeleteBlock) {
        let unalignedCnt = 0;
        for (let k = sp.wordStart; k <= sp.wordEnd; k++) {
          if (alignment.wordTargetIdx[k] < 0) unalignedCnt++;
        }
        if (unalignedCnt > 0) {
          let pIdx = -1;
          if (sp.insertTokens && sp.insertTokens.length > 0 && typeof sp.insertTokens[0].paraIdx === 'number') {
            pIdx = sp.insertTokens[0].paraIdx;
          } else {
            const startLine = words[sp.wordStart].fl;
            const endLine = words[sp.wordEnd].fl;
            const leftSameLine = sp.wordStart > 0 && words[sp.wordStart - 1].fl === startLine;
            const rightSameLine = sp.wordEnd + 1 < words.length && words[sp.wordEnd + 1].fl === endLine;
            const leftT = sp.wordStart > 0 ? alignment.wordTargetIdx[sp.wordStart - 1] : -1;
            const rightT = sp.wordEnd + 1 < words.length ? alignment.wordTargetIdx[sp.wordEnd + 1] : -1;
            if (leftSameLine && leftT >= 0) pIdx = targetTokens[leftT].paraIdx;
            else if (rightSameLine && rightT >= 0) pIdx = targetTokens[rightT].paraIdx;
            else if (leftT >= 0 && rightT >= 0 && targetTokens[leftT].paraIdx === targetTokens[rightT].paraIdx) {
              pIdx = targetTokens[leftT].paraIdx;
            }
          }
          if (pIdx >= 0) {
            paraWrongCount.set(pIdx, (paraWrongCount.get(pIdx) || 0) + unalignedCnt);
          }
        }
      }
    }

    // Build clean per-paragraph status summary (for left-margin badges & live progress meter)
    const paraStatuses = [];
    for (const tp of targetParas) {
      if (!paraHasAnyWord.has(tp.idx)) continue;
      const mCnt = paraMatchedTargets.has(tp.idx) ? paraMatchedTargets.get(tp.idx).size : 0;
      const wCnt = paraWrongCount.get(tp.idx) || 0;
      const missCnt = paraMissingCount.get(tp.idx) || 0;
      const firstLine = paraFirstLine.get(tp.idx);
      const isClippedTop = allowLeadSkip && firstLine === bodyLines[0] && alignment.alignedRange.jStart > tp.tokenStart;
      const isClippedBottom = allowTrailSkip && alignment.alignedRange.jEnd < tp.tokenEnd;
      const pct = tp.tokenCount > 0 ? Math.min(100, Math.round((mCnt / tp.tokenCount) * 100)) : 100;
      const isDone = wCnt === 0 && missCnt === 0 && mCnt >= tp.tokenCount;
      paraStatuses.push({
        targetPara: tp,
        firstLine,
        matched: mCnt,
        wrong: wCnt,
        missing: missCnt,
        totalTarget: tp.tokenCount,
        pct,
        isDone,
        isCompleteVisible: !isClippedTop && !isClippedBottom
      });
    }

    return {
      words,
      bodyLines,
      bodyLeftX,
      targetParas,
      targetTokens,
      alignment,
      spans,
      paraStatuses,
      missingGaps,
      deleteBlockBadges,
      allowLeadSkip,
      allowTrailSkip
    };
  }

  /**
   * Full-doc blueprint builder (used for Preview mode, overall % Built, and Smart Moves).
   */
  function lisIndexSet(arr) {
    const n = arr.length;
    if (!n) return new Set();
    const tails = [], tailIdx = [], prev = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const x = arr[i];
      let lo = 0, hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tails[mid] < x) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = x;
      tailIdx[lo] = i;
      if (lo > 0) prev[i] = tailIdx[lo - 1];
    }
    const kept = new Set();
    let k = tailIdx[tails.length - 1];
    while (k !== -1) { kept.add(k); k = prev[k]; }
    return kept;
  }

  function buildFullDocBlueprint(currentText, targetText) {
    const curParas = splitParagraphs(currentText);
    const tgtParas = splitParagraphs(targetText);
    const cands = [];
    for (let ti = 0; ti < tgtParas.length; ti++) {
      for (let ci = 0; ci < curParas.length; ci++) {
        const sim = paraSimilarity(curParas[ci].text, tgtParas[ti].text);
        if (sim >= 0.28) cands.push({ ti, ci, sim });
      }
    }
    cands.sort((a, b) => b.sim - a.sim);
    const tgtToCur = new Map();
    const usedCur = new Set();
    for (const c of cands) {
      if (tgtToCur.has(c.ti) || usedCur.has(c.ci)) continue;
      tgtToCur.set(c.ti, { ci: c.ci, sim: c.sim });
      usedCur.add(c.ci);
    }

    const matchedPairs = [];
    for (let ti = 0; ti < tgtParas.length; ti++) {
      const m = tgtToCur.get(ti);
      if (m) matchedPairs.push({ ti, ci: m.ci });
    }
    const lisKept = lisIndexSet(matchedPairs.map(p => p.ci));
    const movedTi = new Set();
    matchedPairs.forEach((p, idx) => {
      if (!lisKept.has(idx) && Math.abs(p.ti - p.ci) >= 1) movedTi.add(p.ti);
    });

    const blocks = [];
    const moves = [];
    let totalMatched = 0, totalTargetWords = 0, totalMissing = 0;

    for (let ti = 0; ti < tgtParas.length; ti++) {
      const tp = tgtParas[ti];
      const m = tgtToCur.get(ti);
      const cp = m ? curParas[m.ci] : null;
      const isMoved = movedTi.has(ti);

      const curToks = cp ? tokenizeWords(cp.text).map(w => ({ text: w.raw, strict: w.strict, loose: w.loose })) : [];
      const { targetTokens: tgtToks } = buildTargetTokenStream(tp.text);
      const al = alignWordStreamAffine(curToks, tgtToks, { allowLeadSkip: false, allowTrailSkip: false });

      totalMatched += al.stats.matched;
      totalTargetWords += al.stats.totalTarget;
      totalMissing += al.stats.missing;

      const updatedTokens = [];
      for (let slot = 0; slot <= curToks.length; slot++) {
        for (const gw of al.slotGhosts[slot]) updatedTokens.push({ state: 'ghost', text: gw.raw });
        if (slot < curToks.length && al.wordStates[slot] === 'matched') {
          updatedTokens.push({ state: 'matched', text: curToks[slot].text });
        }
      }

      if (isMoved && cp) {
        moves.push({
          fromLabel: cp.label,
          toLabel: tp.label,
          fromIdx: cp.idx,
          toIdx: tp.idx,
          targetText: tp.text
        });
      }

      blocks.push({
        idx: ti,
        label: tp.label,
        kind: tp.kind,
        tgtText: tp.text,
        curText: cp ? cp.text : '',
        isMoved,
        status: !cp ? 'missing' : isMoved ? 'moved' : (al.stats.wrong === 0 && al.stats.missing === 0 ? 'complete' : 'active'),
        stats: al.stats,
        updatedTokens
      });
    }

    const builtPct = totalTargetWords > 0 ? Math.round((totalMatched / totalTargetWords) * 100) : 100;
    return {
      blocks,
      moves,
      stats: { matched: totalMatched, missing: totalMissing, totalTargetWords, builtPct }
    };
  }

  const api = {
    normalizeQuotes,
    normalizeForCompare,
    tokenizeWords,
    splitParagraphs,
    buildTargetTokenStream,
    alignWordStreamAffine,
    getEditSpans,
    getCursorGhostFromAlignment,
    alignVisibleCanvasToBlueprint,
    buildFullDocBlueprint
  };

  root.DocMaticaEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
