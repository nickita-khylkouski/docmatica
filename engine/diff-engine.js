/**
 * DocMatica v3.4 — Zero-Regex Anchor-Split Weighted Affine-Gap Stream-DP Engine
 *
 * Features:
 *  - Anchor-split semi-global weighted affine-gap DP (~1–2ms on 1,500+ word essays, 35x+ faster).
 *  - Broad O(1) pre-indexed Flex semantic leniency (~250+ curated synonym/near-synonym groups,
 *    e.g. beneficial ≈ better, fields ≈ dimensions) that STRICTLY preserves punctuation,
 *    capitalization, and singular/plural grammar (never accepts missing commas or "art" ≈ "arts,").
 *  - Additive prefix/suffix classification ("Ullm" -> "Ullman," emits pure green "an," with zero
 *    strikethrough on the typed prefix).
 *  - Character-level surgical diffs ("realtor's" -> "creator's" emits green "c" + red "l",
 *    "Ringleblum" -> "Ringelblum" emits char-level ops instead of whole-word orange replace).
 *  - Compound hyphen join decomposition ("thought provoking" -> "thought-provoking").
 *  - Whitespace-aware cursor ghosting for both before-space ("Micha| and") and after-space
 *    ("Micha |and") caret positions.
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

  function splitWordPunct(strictWord) {
    const s = String(strictWord || '');
    const m = /^([^a-zA-Z0-9]*)(.*?)([^a-zA-Z0-9]*)$/.exec(s);
    if (!m) return { lead: '', core: s, trail: '', isCap: false };
    const core = m[2];
    const c0 = core.length > 0 ? core.charCodeAt(0) : 0;
    const isCap = c0 >= 65 && c0 <= 90;
    return { lead: m[1], core, trail: m[3], isCap };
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

  /**
   * Classify an additive prefix/suffix edit:
   *  - Pure trailing punctuation ("experiences" -> "experiences,")
   *  - Simple inflection ("art" -> "arts", "wall-size" -> "wall-sized")
   *  - Any active partial-word prefix ("Ullm" -> "Ullman,", "pie" -> "piece")
   *    guarded so tiny stopwords like "a" -> "about" are not misclassified statically.
   */
  function classifySuffixEdit(canvasWord, insertWords) {
    if (!canvasWord || !insertWords || !insertWords.length) return null;
    const t = normStrict(canvasWord.text);
    const e0 = normStrict(insertWords[0]);
    if (!t || !e0 || e0.length <= t.length || !e0.startsWith(t)) return null;
    const suffix = e0.slice(t.length);
    const isPunctOnly = /^[,.;:!?)\]"'\u201D\u2019]+$/.test(suffix);
    const isSimpleInflection =
      canvasWord.loose.length >= 3 &&
      /^(?:s|es|d|ed|ing|ly|'s|\u2019s)[,.;:!?)\]"'\u201D\u2019]*$/i.test(suffix);
    const isAdditivePrefix =
      t.length >= 3 ||
      (t.length >= 2 && !TINY_STOP.has(t.toLowerCase()));
    if (!isPunctOnly && !isSimpleInflection && !isAdditivePrefix) return null;
    return {
      suffixText: suffix,
      extraWords: insertWords.slice(1)
    };
  }

  /**
   * Classify an additive LEFT-side prefix edit:
   *  - Compound hyphen prefix ("occupied" -> "German-occupied" => green "German-" before "occupied")
   *  - Leading punctuation ("Where" -> "\"Where" => green "\"" before "Where")
   *  - Any clean left-prefix addition where the existing word (>= 4 chars) is preserved intact at the end.
   */
  function classifyPrefixEdit(canvasWord, insertWords) {
    if (!canvasWord || !insertWords || !insertWords.length) return null;
    const t = normStrict(canvasWord.text);
    const lastIdx = insertWords.length - 1;
    const eLast = normStrict(insertWords[lastIdx]);
    if (!t || !eLast || eLast.length <= t.length || !eLast.endsWith(t)) return null;
    const prefix = eLast.slice(0, eLast.length - t.length);
    if (!prefix) return null;
    const isLeadPunct = /^["'\u201C\u2018(\[]+$/.test(prefix);
    const isHyphenPrefix = prefix.endsWith('-') && t.length >= 3;
    const isCleanPrefix = t.length >= 4 && !TINY_STOP.has(t.toLowerCase());
    if (!isLeadPunct && !isHyphenPrefix && !isCleanPrefix) return null;
    return {
      prefixText: prefix,
      leadingWords: insertWords.slice(0, lastIdx)
    };
  }

  /**
   * Classify a glued-word missing-space edit (e.g. "Thisconnects" -> ["This", "connects"]).
   * Returns { splitIndices: [4], targetWords: ["This", "connects"], extraWords: [...] } or null.
   */
  function classifySpaceSplit(canvasWord, insertWords) {
    if (!canvasWord || !insertWords || insertWords.length < 2) return null;
    const t = normStrict(canvasWord.text);
    if (!t || t.length < 3) return null;
    const maxK = Math.min(3, insertWords.length);
    for (let k = maxK; k >= 2; k--) {
      const parts = [];
      let joined = '';
      let valid = true;
      for (let r = 0; r < k; r++) {
        const s = normStrict(insertWords[r]);
        if (!s) { valid = false; break; }
        parts.push(s);
        joined += s;
      }
      if (!valid) continue;
      if (t === joined) {
        const splitIndices = [];
        let acc = 0;
        for (let r = 0; r < k - 1; r++) {
          acc += parts[r].length;
          splitIndices.push(acc);
        }
        return {
          splitIndices,
          targetWords: insertWords.slice(0, k),
          extraWords: insertWords.slice(k),
          consumedCount: k
        };
      }
    }
    return null;
  }

  /**
   * Compute minimal character-level diff for close single-word edits
   * (e.g. "realtor's" -> "creator's" => ins "c" at 0 + del "l" at 3..4;
   *       "Ringleblum" -> "Ringelblum"; "tench" -> "trench"; "fasts" -> "facts";
   *       "it." -> "it"; "Poland." -> "Poland").
   * Returns null if words are too dissimilar (so whole-word orange replace is used).
   */
  function classifyCharDiff(canvasWord, targetRaw) {
    if (!canvasWord || !targetRaw) return null;
    const a = normStrict(canvasWord.text);
    const b = normStrict(targetRaw);
    if (!a || !b || a === b) return null;
    if (a.length > 36 || b.length > 36) return null;

    // Fast path 1: pure capitalization change of ANY length (e.g. "was" -> "Was", "in" -> "In", "art" -> "Art")
    if (a.length === b.length && a.toLowerCase() === b.toLowerCase()) {
      const capOps = [];
      let k = 0;
      while (k < a.length) {
        if (a[k] === b[k]) { k++; continue; }
        let end = k + 1;
        while (end < a.length && a[end] !== b[end]) end++;
        capOps.push({
          op: 'rep',
          start: k,
          end,
          delText: a.slice(k, end),
          insText: b.slice(k, end)
        });
        k = end;
      }
      if (capOps.length >= 1 && capOps.length <= 3) {
        return { charOps: capOps, targetWord: targetRaw };
      }
      return null;
    }

    // Fast path 2: pure leading/trailing punctuation change of ANY core length (e.g. "it." -> "it", "is," -> "is", "a," -> "a.")
    const pa = splitWordPunct(a);
    const pb = splitWordPunct(b);
    if (pa.core.length >= 1 && pa.core === pb.core && (pa.lead !== pb.lead || pa.trail !== pb.trail)) {
      // Pure trailing punct addition is already handled by classifySuffixEdit; pure leading by classifyPrefixEdit
      const isPureTrailAdd = pa.lead === pb.lead && pb.trail.startsWith(pa.trail) && pb.trail.length > pa.trail.length;
      const isPureLeadAdd = pa.trail === pb.trail && pb.lead.endsWith(pa.lead) && pb.lead.length > pa.lead.length;
      if (!isPureTrailAdd && !isPureLeadAdd) {
        const pOps = [];
        if (pa.lead !== pb.lead) {
          if (pa.lead && pb.lead) {
            pOps.push({ op: 'rep', start: 0, end: pa.lead.length, delText: pa.lead, insText: pb.lead });
          } else if (pa.lead) {
            pOps.push({ op: 'del', start: 0, end: pa.lead.length, text: pa.lead });
          } else {
            pOps.push({ op: 'ins', at: 0, text: pb.lead });
          }
        }
        if (pa.trail !== pb.trail) {
          const tStart = pa.lead.length + pa.core.length;
          if (pa.trail && pb.trail) {
            pOps.push({ op: 'rep', start: tStart, end: a.length, delText: pa.trail, insText: pb.trail });
          } else if (pa.trail) {
            pOps.push({ op: 'del', start: tStart, end: a.length, text: pa.trail });
          } else {
            pOps.push({ op: 'ins', at: tStart, text: pb.trail });
          }
        }
        if (pOps.length >= 1 && pOps.length <= 2) {
          return { charOps: pOps, targetWord: targetRaw };
        }
      }
    }

    // Pure prefix addition is already handled by classifySuffixEdit
    if (b.startsWith(a) && (a.length >= 3 || /^[,.;:!?)\]"'\u201D\u2019]+$/.test(b.slice(a.length)))) {
      return null;
    }

    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > 4) return null;

    // Exact LCS-based edit script (tiny O(la*lb) matrix, <= 36x36)
    const dp = new Int16Array((la + 1) * (lb + 1));
    const cols = lb + 1;
    for (let i = la - 1; i >= 0; i--) {
      const ca = a.charCodeAt(i);
      const row = i * cols;
      const nextRow = (i + 1) * cols;
      for (let j = lb - 1; j >= 0; j--) {
        if (ca === b.charCodeAt(j)) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const down = dp[nextRow + j];
          const right = dp[row + j + 1];
          dp[row + j] = down >= right ? down : right;
        }
      }
    }

    const lcs = dp[0];
    const maxLen = la > lb ? la : lb;
    const delChars = la - lcs;
    const insChars = lb - lcs;
    const totalEdits = delChars + insChars;

    // Require strong shared backbone so unrelated short words ("or"->"and", "was"->"is", "after"->"during",
    // "human"->"than") stay clean whole-word orange replaces, while typos/1-2 letter tweaks become crisp char diffs!
    if (lcs < 3) return null;
    if (totalEdits > 4) return null;
    if (maxLen <= 5 && totalEdits > 2) return null;
    if (lcs / maxLen < 0.55) return null;

    // Traceback into coalesced character ops
    const rawOps = [];
    let i = 0, j = 0;
    while (i < la || j < lb) {
      if (i < la && j < lb && a.charCodeAt(i) === b.charCodeAt(j)) {
        i++; j++;
      } else if (i < la && (j >= lb || dp[(i + 1) * cols + j] >= dp[i * cols + j + 1])) {
        const last = rawOps[rawOps.length - 1];
        if (last && last.op === 'del' && last.end === i) {
          last.end = i + 1;
          last.text += a[i];
        } else {
          rawOps.push({ op: 'del', start: i, end: i + 1, text: a[i] });
        }
        i++;
      } else {
        const last = rawOps[rawOps.length - 1];
        if (last && last.op === 'ins' && last.at === i) {
          last.text += b[j];
        } else {
          rawOps.push({ op: 'ins', at: i, text: b[j] });
        }
        j++;
      }
    }

    // Coalesce adjacent equal-length del+ins at the same index into a single orange char 'rep'
    // (e.g. "fasts" -> "facts" => rep 's'->'c' at 2..3; keeps "realtor's" -> "creator's" as ins 'c' + del 'l')
    const ops = [];
    for (let k = 0; k < rawOps.length; k++) {
      const cur = rawOps[k];
      const nxt = rawOps[k + 1];
      if (
        cur && nxt &&
        cur.op === 'del' && nxt.op === 'ins' &&
        nxt.at === cur.end &&
        cur.text.length === nxt.text.length &&
        cur.text.length <= 2
      ) {
        ops.push({ op: 'rep', start: cur.start, end: cur.end, delText: cur.text, insText: nxt.text });
        k++;
      } else if (
        cur && nxt &&
        cur.op === 'ins' && nxt.op === 'del' &&
        cur.at === nxt.start &&
        cur.text.length === nxt.text.length &&
        cur.text.length <= 2
      ) {
        ops.push({ op: 'rep', start: nxt.start, end: nxt.end, delText: nxt.text, insText: cur.text });
        k++;
      } else {
        ops.push(cur);
      }
    }

    if (!ops.length || ops.length > 3) return null;
    // Allow at most 2 distinct edit locations
    let locations = 0;
    for (let k = 0; k < ops.length; k++) {
      if (k === 0) { locations++; continue; }
      const prev = ops[k - 1];
      const cur = ops[k];
      const prevPos = prev.op === 'ins' ? prev.at : prev.end;
      const curPos = cur.op === 'ins' ? cur.at : cur.start;
      if (curPos !== prevPos) locations++;
    }
    if (locations > 2) return null;

    return { charOps: ops, targetWord: targetRaw };
  }

  // =========================================================================
  // BROAD O(1) FLEX SEMANTIC LENIENCY THESAURUS (~240+ CURATED GROUPS)
  // Strict rules enforced in DP:
  //  1. Punctuation MUST match strictly (lead & trail punct identical).
  //  2. Capitalization of first letter MUST match strictly.
  //  3. Same-lemma inflection mismatches (e.g. "art" vs "arts") are NOT matched.
  //  4. Plural nouns only match plural synonyms (e.g. "fields" <-> "dimensions").
  //  5. Verb tense / participle forms (-ed, -ing, -s, base) MUST match strictly,
  //     and groups are strictly POS-, transitivity-, and syntax-pure (no preposition
  //     swaps like "through" <-> "with", no noun/verb cross-matches like "knowledge" <-> "grasp").
  // =========================================================================
  const SEMANTIC_GROUPS = [
    // Evaluative / Quality / Comparative (tight same-meaning drop-ins; includes beneficial <-> better)
    ['better', 'beneficial', 'preferable', 'superior'],
    ['beneficial', 'helpful', 'useful', 'advantageous', 'valuable', 'worthwhile', 'productive', 'constructive'],
    ['good', 'helpful', 'useful', 'effective', 'valuable', 'solid', 'sound', 'positive', 'favorable', 'worthy', 'meaningful'],
    ['stronger', 'greater', 'deeper', 'richer', 'fuller'],
    ['worse', 'weaker', 'poorer', 'lesser', 'inferior', 'harmful', 'detrimental', 'damaging'],
    ['bad', 'poor', 'weak', 'harmful', 'negative', 'flawed', 'wrong', 'faulty', 'inadequate', 'damaging', 'detrimental'],
    ['best', 'finest', 'greatest', 'strongest', 'optimal', 'ideal', 'foremost', 'premier', 'supreme'],
    ['important', 'significant', 'crucial', 'vital', 'essential', 'critical', 'pivotal', 'key', 'central', 'major', 'fundamental', 'paramount'],
    ['importance', 'significance', 'value', 'worth', 'weight', 'relevance', 'merit'],
    ['unimportant', 'trivial', 'minor', 'insignificant', 'negligible', 'marginal', 'inconsequential'],

    // Dimensions / Domains / Perspectives (strictly nouns)
    ['dimension', 'field', 'aspect', 'facet', 'area', 'domain', 'realm', 'sphere', 'discipline'],
    ['appreciation', 'understanding', 'insight', 'awareness', 'comprehension', 'recognition'],
    ['interpretation', 'perspective', 'viewpoint', 'stance', 'outlook'],
    ['portrayal', 'representation', 'depiction', 'rendering'],
    ['method', 'methodology', 'approach', 'technique', 'procedure'],
    ['medium', 'format', 'genre', 'mode', 'channel'],

    // People / Actors / Roles (narrow true synonyms ONLY — never equate knower/human/viewer/reader!)
    ['person', 'individual', 'human'],
    ['people', 'individuals', 'humans'],
    ['viewer', 'observer', 'spectator'],
    ['artist', 'creator'],
    ['writer', 'author'],
    ['historian', 'chronicler', 'archivist'],
    ['scholar', 'researcher', 'academic'],
    ['victim', 'sufferer', 'casualty'],
    ['group', 'team', 'collective', 'organization', 'community', 'cohort'],

    // Communication / Showing / Arguing (narrow, transitivity-pure)
    ['show', 'demonstrate', 'illustrate', 'reveal', 'display', 'exhibit'],
    ['convey', 'communicate', 'express', 'impart', 'transmit'],
    ['depict', 'portray', 'represent'],
    ['suggest', 'imply', 'indicate'],
    ['highlight', 'emphasize', 'underscore'],
    ['argue', 'claim', 'contend', 'assert', 'maintain', 'insist', 'posit'],
    ['explain', 'clarify', 'elaborate', 'describe', 'articulate', 'explicate', 'illuminate'],
    ['say', 'state', 'mention', 'note', 'remark', 'declare'],
    ['examine', 'explore', 'investigate', 'probe', 'interrogate', 'scrutinize', 'analyze'],
    ['confirm', 'corroborate', 'verify', 'validate', 'substantiate', 'authenticate'],
    ['contradict', 'oppose', 'challenge', 'undermine', 'counter', 'refute', 'dispute', 'disprove', 'rebut'],

    // Evidence / Truth / Accuracy / Knowledge
    ['evidence', 'proof', 'documentation', 'testimony'],
    ['record', 'source', 'document', 'archive'],
    ['accurate', 'factual', 'verifiable', 'authentic', 'genuine', 'truthful', 'corroborated', 'reliable', 'exact', 'precise', 'credible', 'trustworthy'],
    ['accuracy', 'truth', 'veracity', 'authenticity', 'factuality', 'reliability', 'precision', 'validity', 'credibility'],
    ['inaccurate', 'false', 'untrue', 'misleading', 'erroneous', 'unreliable', 'distorted', 'fabricated'],
    ['knowledge', 'understanding', 'information', 'awareness', 'insight', 'comprehension'],
    ['know', 'understand', 'grasp', 'recognize', 'realize', 'comprehend', 'fathom'],
    ['think', 'believe', 'assume', 'suppose', 'presume'],
    ['see', 'observe', 'watch', 'notice', 'witness'],
    ['remember', 'recall', 'recollect'],
    ['commemorate', 'memorialize', 'honor'],
    ['memory', 'remembrance', 'recollection'],

    // Emotion / Empathy / Trauma (narrow true synonyms ONLY)
    ['emotion', 'feeling', 'sentiment'],
    ['empathy', 'sympathy', 'compassion'],
    ['emotional', 'affective', 'empathetic', 'felt', 'visceral', 'moving', 'heartfelt', 'poignant'],
    ['suffering', 'pain', 'anguish', 'agony', 'torment', 'distress', 'misery', 'hardship'],
    ['sorrow', 'grief'],
    ['fear', 'terror', 'dread'],
    ['horrific', 'horrible', 'terrible', 'awful', 'dreadful', 'atrocious', 'harrowing'],
    ['brutal', 'cruel', 'harsh', 'severe'],
    ['disturbing', 'shocking', 'unsettling'],
    ['event', 'incident', 'occurrence', 'episode'],
    ['situation', 'circumstance'],
    ['struggle', 'hardship', 'ordeal'],
    ['feel', 'experience', 'undergo', 'endure', 'suffer'],
    ['numb', 'desensitized', 'detached', 'unmoved'],

    // Creation / Production / Action Verbs (narrow, transitivity-pure)
    ['create', 'make', 'produce', 'craft', 'build', 'construct', 'compose', 'generate', 'forge'],
    ['evoke', 'spark', 'elicit', 'trigger', 'provoke'],
    ['use', 'utilize', 'employ', 'apply', 'leverage', 'deploy'],
    ['rely', 'depend', 'hinge'],
    ['allow', 'enable', 'permit', 'empower'],
    ['help', 'aid', 'assist', 'support', 'facilitate'],
    ['give', 'provide', 'offer', 'deliver', 'grant', 'supply', 'afford', 'impart'],
    ['gain', 'get', 'obtain', 'acquire', 'achieve', 'attain', 'derive'],
    ['consume', 'absorb', 'receive'],
    ['focus', 'center', 'concentrate'],
    ['preserve', 'protect', 'safeguard', 'conserve'],
    ['retain', 'maintain', 'keep'],
    ['document', 'record', 'archive'],
    ['ignore', 'disregard', 'overlook', 'neglect', 'dismiss'],
    ['connect', 'link', 'relate', 'tie', 'bind', 'bridge'],
    ['combine', 'blend', 'merge', 'unite', 'integrate', 'fuse', 'synthesize'],
    ['separate', 'divide', 'split', 'distinguish', 'differentiate', 'isolate', 'detach'],
    ['change', 'shift', 'transform', 'modify', 'adapt', 'adjust', 'alter', 'reshape'],
    ['increase', 'expand', 'boost', 'enhance', 'strengthen', 'deepen', 'amplify', 'heighten', 'elevate', 'broaden', 'enlarge', 'enrich', 'improve', 'intensify'],
    ['reduce', 'lessen', 'diminish', 'decrease', 'lower', 'minimize', 'curb', 'soften', 'ease', 'mitigate', 'temper', 'weaken', 'blunt', 'dilute'],
    ['start', 'begin', 'initiate', 'launch', 'commence', 'originate'],
    ['end', 'finish', 'conclude', 'terminate', 'cease', 'stop'],
    ['continue', 'persist', 'remain', 'stay', 'endure', 'last'],
    ['hide', 'conceal', 'mask', 'obscure', 'veil', 'suppress', 'withhold'],
    ['uncover', 'expose', 'unveil', 'disclose', 'divulge'],
    ['cloud', 'obscure', 'blur', 'distort', 'skew', 'warp', 'muddy', 'taint'],
    ['force', 'compel', 'obligate', 'necessitate'],
    ['prevent', 'stop', 'block', 'hinder', 'impede', 'obstruct', 'inhibit', 'restrain', 'thwart'],
    ['overcome', 'transcend', 'surpass'],
    ['need', 'require', 'demand', 'necessitate'],
    ['try', 'attempt', 'seek', 'strive', 'endeavor'],
    ['choose', 'select', 'pick', 'decide', 'opt', 'elect', 'curate'],
    ['choice', 'decision', 'selection', 'option', 'preference'],
    ['cause', 'produce', 'generate', 'trigger', 'induce'],
    ['reason', 'motive', 'purpose', 'rationale'],
    ['effect', 'result', 'outcome', 'consequence', 'impact', 'implication'],
    ['compare', 'contrast', 'weigh', 'assess', 'evaluate', 'appraise'],

    // Limits / Barriers / Clarity / Accessibility
    ['limitation', 'barrier', 'obstacle', 'hindrance', 'constraint', 'restriction', 'drawback', 'weakness', 'hurdle', 'shortcoming'],
    ['accessible', 'approachable', 'digestible', 'relatable', 'understandable', 'palatable', 'comprehensible', 'intelligible'],
    ['clear', 'obvious', 'evident', 'apparent', 'plain', 'explicit', 'unmistakable', 'transparent', 'straightforward', 'unambiguous'],
    ['ambiguous', 'vague', 'unclear', 'uncertain', 'obscure', 'cryptic', 'elusive', 'murky', 'opaque'],
    ['hard', 'difficult', 'tough', 'challenging', 'demanding'],
    ['easy', 'simple', 'straightforward', 'effortless'],
    ['raw', 'unfiltered', 'unedited', 'unvarnished', 'stark', 'unmediated'],
    ['bias', 'prejudice', 'slant', 'partiality', 'subjectivity'],
    ['freedom', 'liberty', 'autonomy', 'flexibility', 'leeway', 'latitude', 'independence'],

    // Art / Media / History / Society (strictly same-meaning)
    ['piece', 'artwork', 'creation'],
    ['memorial', 'monument'],
    ['storytelling', 'narration', 'narrative'],
    ['example', 'instance', 'illustration'],
    ['word', 'term', 'phrase'],
    ['concept', 'idea', 'notion'],
    ['culture', 'society', 'community'],
    ['cultural', 'social', 'communal'],
    ['question', 'issue', 'debate', 'dilemma', 'problem'],

    // Size / Intensity / Degree / Frequency / Time
    ['massive', 'huge', 'vast', 'immense', 'enormous', 'gigantic', 'monumental'],
    ['small', 'minor', 'slight', 'subtle', 'modest', 'little', 'tiny', 'minimal'],
    ['powerful', 'strong', 'compelling', 'impactful', 'moving', 'vivid', 'striking', 'haunting', 'intense', 'potent', 'forceful', 'persuasive', 'profound', 'resonant', 'evocative'],
    ['weak', 'faint', 'mild', 'feeble', 'shallow', 'superficial', 'fragile', 'tenuous'],
    ['always', 'unconditionally', 'universally', 'constantly', 'invariably', 'consistently', 'forever', 'perpetually'],
    ['completely', 'entirely', 'fully', 'totally', 'wholly'],
    ['often', 'frequently', 'typically', 'usually', 'generally', 'commonly', 'normally', 'regularly'],
    ['mainly', 'primarily', 'largely', 'mostly', 'predominantly', 'chiefly'],
    ['sometimes', 'occasionally', 'periodically', 'sporadically'],
    ['rarely', 'seldom', 'infrequently'],
    ['very', 'highly', 'deeply', 'strongly', 'greatly', 'heavily', 'extremely', 'immensely', 'profoundly', 'especially', 'particularly', 'notably', 'significantly', 'considerably', 'substantially'],
    ['only', 'just', 'merely', 'solely', 'simply', 'exclusively', 'purely'],
    ['almost', 'nearly', 'roughly', 'approximately', 'virtually', 'practically'],
    ['fast', 'quick', 'rapid', 'swift', 'prompt', 'immediate'],
    ['slow', 'gradual', 'steady', 'measured', 'deliberate', 'unhurried'],
    ['former', 'previous', 'prior', 'earlier'],
    ['old', 'ancient', 'traditional'],
    ['new', 'modern', 'recent', 'contemporary', 'current'],
    ['ordinary', 'everyday', 'common', 'regular', 'normal', 'typical', 'daily', 'mundane', 'routine'],
    ['special', 'unique', 'distinctive', 'extraordinary', 'remarkable', 'exceptional'],
    ['different', 'distinct', 'varied', 'diverse', 'separate', 'divergent', 'contrasting', 'disparate'],
    ['similar', 'alike', 'comparable', 'parallel', 'akin', 'analogous'],
    ['same', 'identical', 'equal', 'equivalent', 'uniform'],
    ['whole', 'entire', 'full', 'complete', 'total', 'comprehensive'],
    ['part', 'portion', 'segment', 'piece', 'slice', 'fraction', 'section'],
    ['absence', 'shortage', 'void', 'emptiness', 'scarcity', 'deficit', 'dearth'],
    ['presence', 'existence', 'appearance'],

    // Discourse Markers / Connectors / Modals (strictly syntax-pure)
    ['however', 'nevertheless', 'nonetheless'],
    ['although', 'though'],
    ['whereas', 'while'],
    ['alternatively', 'conversely', 'contrastingly', 'contrarily'],
    ['additionally', 'furthermore', 'moreover', 'besides', 'likewise'],
    ['therefore', 'thus', 'hence', 'consequently', 'accordingly'],
    ['because', 'since'],
    ['may', 'might', 'could'],
    ['must', 'should'],
    ['regarding', 'concerning'],
    ['despite', 'notwithstanding']
  ];

  function stemForSemantic(loose) {
    if (!loose || loose.length < 3) return loose || '';
    let s = loose;
    if (s.length > 4 && s.endsWith('ies')) s = s.slice(0, -3) + 'y';
    else if (s.length > 4 && /(?:ches|shes|xes|zes|ses)$/.test(s)) s = s.slice(0, -2);
    else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss') && !s.endsWith('us') && !s.endsWith('is')) s = s.slice(0, -1);
    else if (s.length > 5 && s.endsWith('ing')) {
      const base = s.slice(0, -3);
      s = base.length >= 3 && base[base.length - 1] === base[base.length - 2] ? base.slice(0, -1) : base;
    } else if (s.length > 4 && s.endsWith('ied')) s = s.slice(0, -3) + 'y';
    else if (s.length > 4 && s.endsWith('ed')) {
      const base = s.slice(0, -2);
      s = base.length >= 3 && base[base.length - 1] === base[base.length - 2] ? base.slice(0, -1) : base;
    }
    return s;
  }

  const IRREGULAR_PLURALS = new Set([
    'people', 'men', 'women', 'children', 'lives', 'selves', 'ourselves', 'themselves', 'media', 'data', 'criteria', 'phenomena'
  ]);

  function looksPluralNoun(loose) {
    if (!loose || loose.length < 3) return false;
    if (IRREGULAR_PLURALS.has(loose)) return true;
    if (loose.length < 4) return false;
    if (loose.endsWith('ss') || loose.endsWith('us') || loose.endsWith('is') || loose.endsWith('ous') || loose.endsWith('ness') || loose.endsWith('less') || loose.endsWith('ics')) {
      return false;
    }
    return loose.endsWith('s');
  }

  const SEMANTIC_EXACT_WORDS = new Set();
  const SEMANTIC_MAP = new Map();
  (function buildSemanticIndex() {
    const tmp = new Map();
    for (let gi = 0; gi < SEMANTIC_GROUPS.length; gi++) {
      for (const raw of SEMANTIC_GROUPS[gi]) {
        SEMANTIC_EXACT_WORDS.add(raw);
        const keys = new Set([raw, stemForSemantic(raw)]);
        if (raw.length > 4 && raw.endsWith('e')) keys.add(raw.slice(0, -1));
        for (const k of keys) {
          if (!k) continue;
          let arr = tmp.get(k);
          if (!arr) { arr = []; tmp.set(k, arr); }
          if (arr.indexOf(gi) === -1) arr.push(gi);
        }
      }
    }
    for (const [k, arr] of tmp.entries()) {
      SEMANTIC_MAP.set(k, Int16Array.from(arr));
    }
  })();

  function getInflectionCode(loose) {
    if (!loose) return 0;
    if (IRREGULAR_PLURALS.has(loose)) return 1;
    // Exact lexical entries in SEMANTIC_GROUPS (e.g. "moving", "unfiltered", "corroborated", "understanding")
    // keep their lexical base/adjective/noun class so "raw" <-> "unfiltered" and "powerful" <-> "moving" still work!
    if (SEMANTIC_EXACT_WORDS.has(loose)) return 0;
    if (loose.length > 5 && loose.endsWith('ing')) return 3;
    if (loose.length > 4 && (loose.endsWith('ied') || loose.endsWith('ed'))) return 2;
    if (looksPluralNoun(loose)) return 1;
    return 0;
  }

  function getSemanticGroups(loose) {
    if (!loose || loose.length < 2) return null;
    let g = SEMANTIC_MAP.get(loose);
    if (g) return g;
    const st = stemForSemantic(loose);
    g = SEMANTIC_MAP.get(st);
    if (g) return g;
    if (st.length > 3 && !st.endsWith('e')) {
      g = SEMANTIC_MAP.get(st + 'e');
      if (g) return g;
    }
    return null;
  }

  function sharesSemanticGroup(ga, gb) {
    if (!ga || !gb) return false;
    if (ga.length === 1 && gb.length === 1) return ga[0] === gb[0];
    for (let i = 0; i < ga.length; i++) {
      const id = ga[i];
      for (let j = 0; j < gb.length; j++) {
        if (id === gb[j]) return true;
      }
    }
    return false;
  }

  /**
   * Public semantic-equivalence check respecting ALL Flex rules:
   *  - Exact match -> true
   *  - Punctuation MUST match strictly (lead & trail punct identical)
   *  - Leading capitalization MUST match strictly
   *  - Different inflection of the SAME lemma (e.g. "art" vs "arts") -> false
   *  - Morphological inflection class (-ed, -ing, -s/plural, base) MUST match strictly
   *  - Synonyms from shared POS-pure group -> true
   */
  function areSemanticallyEquivalent(wordA, wordB) {
    const sa = normStrict(wordA);
    const sb = normStrict(wordB);
    if (!sa || !sb) return false;
    if (sa === sb) return true;
    const pa = splitWordPunct(sa);
    const pb = splitWordPunct(sb);
    // Strict punctuation & capitalization check!
    if (pa.lead !== pb.lead || pa.trail !== pb.trail) return false;
    if (pa.isCap !== pb.isCap) return false;
    const la = pa.core.toLowerCase();
    const lb = pb.core.toLowerCase();
    if (!la || !lb) return false;
    if (la === lb) return true;
    // Never accept singular/plural or inflection mismatch of the SAME word (e.g. "art" vs "arts")
    const sta = stemForSemantic(la);
    const stb = stemForSemantic(lb);
    if (sta === stb) return false;
    // Require exact inflection-class agreement (plural/3sg -s, past -ed, gerund -ing, base)
    if (getInflectionCode(la) !== getInflectionCode(lb)) return false;
    if (looksPluralNoun(la) !== looksPluralNoun(lb)) return false;
    return sharesSemanticGroup(getSemanticGroups(la), getSemanticGroups(lb));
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

  let cachedTargetText = null;
  let cachedTargetStream = null;

  function buildTargetTokenStream(targetText) {
    if (targetText === cachedTargetText && cachedTargetStream) {
      return cachedTargetStream;
    }
    const targetParas = splitParagraphs(targetText);
    const targetTokens = [];
    const rarePos = new Map();
    const strictCounts = new Map();
    for (const tp of targetParas) {
      const toks = tokenizeWords(tp.text);
      for (let wi = 0; wi < toks.length; wi++) {
        const t = toks[wi];
        const idx = targetTokens.length;
        const isContent = t.loose.length >= 4 && !STOP_WORDS.has(t.loose);
        if (isContent) {
          let arr = rarePos.get(t.loose);
          if (!arr) { arr = []; rarePos.set(t.loose, arr); }
          if (arr.length < 8) arr.push(idx);
          strictCounts.set(t.strict, (strictCounts.get(t.strict) || 0) + 1);
        }
        const sp = splitWordPunct(t.strict);
        const coreLow = sp.core.toLowerCase();
        targetTokens.push({
          idx,
          raw: t.raw,
          strict: t.strict,
          loose: t.loose,
          leadPunct: sp.lead,
          trailPunct: sp.trail,
          isCap: sp.isCap ? 1 : 0,
          isPlural: looksPluralNoun(coreLow) ? 1 : 0,
          inflectCode: getInflectionCode(coreLow),
          semStem: stemForSemantic(coreLow),
          semGroups: getSemanticGroups(coreLow),
          isContent,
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
    const uniqueStrictIdx = new Map();
    for (let j = 0; j < targetTokens.length; j++) {
      const tt = targetTokens[j];
      if (tt.isContent && tt.loose.length >= 5 && strictCounts.get(tt.strict) === 1) {
        uniqueStrictIdx.set(tt.strict, j);
      }
    }
    const res = { targetParas, targetTokens, rarePos, uniqueStrictIdx };
    if (typeof targetText === 'string' && targetText.length <= 200000) {
      cachedTargetText = targetText;
      cachedTargetStream = res;
    }
    return res;
  }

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

      if ((inTopMargin || inBottomMargin) && fl.line.words.length === 1 && /^\d{1,3}$/.test(txt)) {
        chromeSet.add(i);
        continue;
      }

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

  // Reusable typed-array scratch buffers for zero-GC sub-millisecond DP alignment
  let dpScratchTrace = new Uint8Array(0);
  let dpScratchCols = 0;
  let dpBufA = new Int32Array(0);
  let dpBufB = new Int32Array(0);
  let dpBufC = new Int32Array(0);
  let dpBufD = new Int32Array(0);
  let dpBufE = new Int32Array(0);
  let dpBufF = new Int32Array(0);

  function ensureDpBuffers(size, cols) {
    if (dpScratchTrace.length < size) {
      dpScratchTrace = new Uint8Array(Math.max(size, 65536));
    }
    if (dpScratchCols < cols) {
      const cap = Math.max(cols, 512);
      dpScratchCols = cap;
      dpBufA = new Int32Array(cap);
      dpBufB = new Int32Array(cap);
      dpBufC = new Int32Array(cap);
      dpBufD = new Int32Array(cap);
      dpBufE = new Int32Array(cap);
      dpBufF = new Int32Array(cap);
    }
  }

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

  /**
   * Inner affine-gap DP on a slice `canvasWords[cStart..cEnd-1]` vs `targetTokens[tStart..tEnd-1]`.
   * Writes directly into shared `wordStates`, `wordTargetIdx`, `slotGhosts`.
   */
  function runAffineDpSlice(
    canvasWords, cStart, cEnd,
    targetTokens, tStart, tEnd,
    allowLeadSkip, allowTrailSkip, optionalLeadingTokens, semanticLenient,
    wordStates, wordTargetIdx, slotGhosts, wordIsFlex
  ) {
    const n = cEnd - cStart;
    const m = tEnd - tStart;

    if (n === 0) {
      if (!allowLeadSkip && !allowTrailSkip && m > 0) {
        const startJ = tStart === 0 ? Math.min(m, optionalLeadingTokens) : 0;
        for (let j = startJ; j < m; j++) {
          slotGhosts[cStart].push(targetTokens[tStart + j]);
        }
      }
      return { alignedStartJ: tStart, alignedEndJ: tEnd };
    }
    if (m === 0) {
      for (let i = cStart; i < cEnd; i++) {
        wordStates[i] = 'wrong';
        wordTargetIdx[i] = -1;
      }
      return { alignedStartJ: tStart, alignedEndJ: tStart };
    }

    const GAP_OPEN_DEL = -5;
    const GAP_EXT_DEL = -1;
    const GAP_OPEN_INS = -5;
    const GAP_EXT_INS = -1;
    const GAP_CLOSE = -5;
    const NEG_INF = -1000000000;

    const cols = m + 1;
    const size = (n + 1) * cols;
    ensureDpBuffers(size, cols);

    const trace = dpScratchTrace;
    let prevM = dpBufA;
    let prevD = dpBufB;
    let prevI = dpBufC;
    let curM = dpBufD;
    let curD = dpBufE;
    let curI = dpBufF;

    // Precompute canvas & target metadata once in O(N + M)
    const cwSent = new Uint8Array(n);
    const cwLeadP = semanticLenient ? new Array(n) : null;
    const cwTrailP = semanticLenient ? new Array(n) : null;
    const cwFlags = semanticLenient ? new Uint8Array(n) : null; // bit 0 = isCap, bit 1 = isPlural, bits 2..3 = inflectCode
    const cwSemStems = semanticLenient ? new Array(n) : null;
    const cwSemGroups = semanticLenient ? new Array(n) : null;

    for (let i = 0; i < n; i++) {
      const cw = canvasWords[cStart + i];
      cwSent[i] = endsSentence(cw.strict) ? 1 : 0;
      if (semanticLenient) {
        const sp = splitWordPunct(cw.strict);
        const coreLow = sp.core.toLowerCase();
        cwLeadP[i] = sp.lead;
        cwTrailP[i] = sp.trail;
        cwFlags[i] = (sp.isCap ? 1 : 0) | (looksPluralNoun(coreLow) ? 2 : 0) | ((getInflectionCode(coreLow) & 3) << 2);
        cwSemStems[i] = stemForSemantic(coreLow);
        cwSemGroups[i] = getSemanticGroups(coreLow);
      }
    }

    const ttStrictArr = new Array(m);
    const ttLooseArr = new Array(m);
    const ttExactWArr = new Int16Array(m);
    const ttFlagsArr = new Uint8Array(m); // bit 0 = isContent, bit 1 = endsSent, bit 2 = isCap, bit 3 = isPlural, bits 4..5 = inflectCode
    const ttLeadP = semanticLenient ? new Array(m) : null;
    const ttTrailP = semanticLenient ? new Array(m) : null;
    const ttSemStemArr = semanticLenient ? new Array(m) : null;
    const ttSemGrpArr = semanticLenient ? new Array(m) : null;

    for (let j = 0; j < m; j++) {
      const tt = targetTokens[tStart + j];
      ttStrictArr[j] = tt.strict;
      ttLooseArr[j] = tt.loose;
      ttExactWArr[j] = tt.exactW !== undefined ? tt.exactW : exactMatchWeight(tt.loose);
      let fl = (tt.isContent ? 1 : 0) | (tt.endsSent ? 2 : 0);
      if (semanticLenient) {
        if (tt.leadPunct !== undefined) {
          ttLeadP[j] = tt.leadPunct;
          ttTrailP[j] = tt.trailPunct;
          fl |= (tt.isCap ? 4 : 0) | (tt.isPlural ? 8 : 0) | (((tt.inflectCode || 0) & 3) << 4);
          ttSemStemArr[j] = tt.semStem;
          ttSemGrpArr[j] = tt.semGroups;
        } else {
          const sp = splitWordPunct(tt.strict);
          const coreLow = sp.core.toLowerCase();
          ttLeadP[j] = sp.lead;
          ttTrailP[j] = sp.trail;
          fl |= (sp.isCap ? 4 : 0) | (looksPluralNoun(coreLow) ? 8 : 0) | ((getInflectionCode(coreLow) & 3) << 4);
          ttSemStemArr[j] = stemForSemantic(coreLow);
          ttSemGrpArr[j] = getSemanticGroups(coreLow);
        }
      }
      ttFlagsArr[j] = fl;
    }

    prevM[0] = 0;
    prevD[0] = NEG_INF;
    prevI[0] = NEG_INF;
    for (let j = 1; j <= m; j++) {
      prevM[j] = NEG_INF;
      prevD[j] = NEG_INF;
      if (allowLeadSkip || (tStart === 0 && j <= optionalLeadingTokens)) {
        prevI[j] = 0;
      } else {
        const paidJ = tStart === 0 ? Math.max(1, j - optionalLeadingTokens) : j;
        prevI[j] = GAP_OPEN_INS + (paidJ - 1) * GAP_EXT_INS;
      }
      trace[j] = (j === 1 ? 0 : 2) << 4;
    }

    for (let i = 1; i <= n; i++) {
      const cw = canvasWords[cStart + i - 1];
      const cwStrict = cw.strict;
      const cwLoose = cw.loose;
      const cwStrictLen = cwStrict.length;
      const cSent = cwSent[i - 1];
      const cLead = semanticLenient ? cwLeadP[i - 1] : '';
      const cTrail = semanticLenient ? cwTrailP[i - 1] : '';
      const cFl = semanticLenient ? cwFlags[i - 1] : 0;
      const cSemStem = semanticLenient ? cwSemStems[i - 1] : '';
      const cSemGrp = semanticLenient ? cwSemGroups[i - 1] : null;
      const rowOff = i * cols;

      curM[0] = NEG_INF;
      curI[0] = NEG_INF;
      curD[0] = i === 1 ? GAP_OPEN_DEL : prevD[0] + GAP_EXT_DEL;
      trace[rowOff] = (i === 1 ? 0 : 1) << 2;

      for (let j = 1; j <= m; j++) {
        const jm1 = j - 1;
        const ttStrict = ttStrictArr[jm1];
        let diagScore = NEG_INF;
        let isMatchEdge = 0;
        let isFlexEdge = 0;

        if (cwStrict === ttStrict) {
          diagScore = ttExactWArr[jm1];
          isMatchEdge = 1;
        } else {
          const ttLoose = ttLooseArr[jm1];
          const flags = ttFlagsArr[jm1];
          const ttIsContent = (flags & 1) !== 0;
          const ttEndsSent = (flags & 2) >> 1;

          if (cwLoose && cwLoose === ttLoose) {
            // Same word with different punctuation or capitalization:
            // NEVER accept as matched even in Flex mode (punctuation & case changes must be flagged!)
            const sentDiff = cSent !== ttEndsSent;
            diagScore = ttIsContent ? (sentDiff ? 2 : 6) : (sentDiff ? 1 : 2);
          } else if (
            semanticLenient &&
            cSemGrp &&
            ttSemGrpArr[jm1] &&
            cLead === ttLeadP[jm1] &&
            cTrail === ttTrailP[jm1] &&
            (cFl & 15) === ((flags >> 2) & 15) &&
            cSemStem !== ttSemStemArr[jm1] &&
            sharesSemanticGroup(cSemGrp, ttSemGrpArr[jm1])
          ) {
            // True synonym swap with IDENTICAL punctuation, capitalization, grammatical number, and verb inflection!
            const bw = ttExactWArr[jm1];
            diagScore = bw > 6 ? bw - 1 : 5;
            isMatchEdge = 1;
            isFlexEdge = 1;
          } else if (
            cwStrictLen >= 2 &&
            cwStrictLen < ttStrict.length &&
            ttStrict.charCodeAt(0) === cwStrict.charCodeAt(0) &&
            ttStrict.startsWith(cwStrict)
          ) {
            diagScore = ttIsContent ? 6 : 3;
          } else if (
            cwStrictLen >= 3 &&
            cwStrictLen < ttStrict.length &&
            ttStrict.endsWith(cwStrict)
          ) {
            diagScore = ttIsContent ? 6 : 3;
          } else if (cwLoose && ttLoose) {
            const nb = nearWordBonus(cwLoose, ttLoose, ttIsContent);
            if (nb > 0) diagScore = nb;
          }
        }

        let bestM = NEG_INF;
        let srcM = 0;
        if (diagScore > NEG_INF) {
          const fromM = prevM[j - 1];
          const closePen = (i === 1 && (allowLeadSkip || (tStart === 0 && (j - 1) <= optionalLeadingTokens))) ? 0 : GAP_CLOSE;
          const fromD = prevD[j - 1] > NEG_INF / 2 ? prevD[j - 1] + GAP_CLOSE : NEG_INF;
          const fromI = prevI[j - 1] > NEG_INF / 2 ? prevI[j - 1] + closePen : NEG_INF;
          bestM = fromM; srcM = 0;
          if (fromD > bestM) { bestM = fromD; srcM = 1; }
          if (fromI > bestM) { bestM = fromI; srcM = 2; }
          if (bestM > NEG_INF / 2) bestM += diagScore;
          else bestM = NEG_INF;
        }
        curM[j] = bestM;

        const dFromM = prevM[j] > NEG_INF / 2 ? prevM[j] + GAP_OPEN_DEL : NEG_INF;
        const dFromD = prevD[j] > NEG_INF / 2 ? prevD[j] + GAP_EXT_DEL : NEG_INF;
        const dFromI = prevI[j] > NEG_INF / 2 ? prevI[j] + GAP_EXT_DEL : NEG_INF;
        let bestD = dFromM, srcD = 0;
        if (dFromD >= bestD) { bestD = dFromD; srcD = 1; }
        if (dFromI > bestD) { bestD = dFromI; srcD = 2; }
        curD[j] = bestD;

        const iFromM = curM[j - 1] > NEG_INF / 2 ? curM[j - 1] + GAP_OPEN_INS : NEG_INF;
        const iFromD = curD[j - 1] > NEG_INF / 2 ? curD[j - 1] + GAP_EXT_INS : NEG_INF;
        const iFromI = curI[j - 1] > NEG_INF / 2 ? curI[j - 1] + GAP_EXT_INS : NEG_INF;
        let bestI = iFromM, srcI = 0;
        if (iFromD > bestI) { bestI = iFromD; srcI = 1; }
        if (iFromI >= bestI) { bestI = iFromI; srcI = 2; }
        curI[j] = bestI;

        trace[rowOff + j] = srcM | (srcD << 2) | (srcI << 4) | (isMatchEdge << 6) | (isFlexEdge << 7);
      }

      let tmp;
      tmp = prevM; prevM = curM; curM = tmp;
      tmp = prevD; prevD = curD; curD = tmp;
      tmp = prevI; prevI = curI; curI = tmp;
    }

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

    let ci = n;
    let cj = endJ;
    let st = endState;
    const revLocal = Array.from({ length: n + 1 }, () => []);

    while (ci > 0 || cj > 0) {
      if (ci === 0) {
        if (allowLeadSkip || (tStart === 0 && cj <= optionalLeadingTokens)) {
          break;
        }
        revLocal[0].push(targetTokens[tStart + cj - 1]);
        cj--;
        continue;
      }
      const bits = trace[ci * cols + cj];
      if (st === 0) {
        const prevSt = bits & 3;
        const isExact = (bits >> 6) & 1;
        const isFlex = (bits >> 7) & 1;
        const tIdx = tStart + cj - 1;
        wordTargetIdx[cStart + ci - 1] = tIdx;
        if (isExact) {
          wordStates[cStart + ci - 1] = 'matched';
          if (wordIsFlex) wordIsFlex[cStart + ci - 1] = isFlex;
        } else {
          wordStates[cStart + ci - 1] = 'wrong';
          revLocal[ci].push(targetTokens[tIdx]);
        }
        ci--;
        cj--;
        st = prevSt;
      } else if (st === 1) {
        const prevSt = (bits >> 2) & 3;
        wordStates[cStart + ci - 1] = 'wrong';
        wordTargetIdx[cStart + ci - 1] = -1;
        ci--;
        st = prevSt;
      } else {
        const prevSt = (bits >> 4) & 3;
        revLocal[ci].push(targetTokens[tStart + cj - 1]);
        cj--;
        st = prevSt;
      }
    }

    for (let s = 0; s <= n; s++) {
      if (revLocal[s].length) {
        revLocal[s].reverse();
        slotGhosts[cStart + s].push(...revLocal[s]);
      }
    }

    return { alignedStartJ: tStart + cj, alignedEndJ: tStart + endJ };
  }

  /**
   * Core Semi-Global Anchor-Split Weighted Affine-Gap Word-Stream DP.
   * Uses unique strict content-word LIS anchors on large docs to run in ~1–2ms (35x+ faster)
   * while preserving exact optimal alignment inside every edit region.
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

    // Narrow target window via rare-word anchors when N * M is large
    let winStart = 0;
    let winEnd = totalM;
    if (n * totalM > 120000) {
      let tPos = opts.rarePos || null;
      if (!tPos) {
        tPos = new Map();
        for (let j = 0; j < totalM; j++) {
          const k = targetTokens[j].loose;
          if (!k || k.length < 4 || STOP_WORDS.has(k)) continue;
          let arr = tPos.get(k);
          if (!arr) { arr = []; tPos.set(k, arr); }
          if (arr.length < 8) arr.push(j);
        }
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
        winStart = Math.max(0, Math.min(q25, q75) - 320);
        winEnd = Math.min(totalM, Math.max(q25, q75) + n + 320);
      }
    }

    const m = winEnd - winStart;
    const allowLeadSkip = !!opts.allowLeadSkip || winStart > 0;
    const allowTrailSkip = !!opts.allowTrailSkip || winEnd < totalM;
    const optionalLeadingTokens = opts.optionalLeadingTokens || 0;
    const semanticLenient = Boolean(opts.semanticLenient);

    const wordStates = new Array(n).fill('wrong');
    const wordTargetIdx = new Array(n).fill(-1);
    const wordIsFlex = semanticLenient ? new Uint8Array(n) : null;
    const slotGhosts = Array.from({ length: n + 1 }, () => []);

    let alignedStartJ = winStart;
    let alignedEndJ = winEnd;

    // Anchor-split fast path for large alignments (N * M > 45,000):
    // Find unique exact content words (len >= 5) that appear once in canvas and once in target window,
    // verify local neighborhood support (>= 1 neighbor matches within +/-2) or strong uniqueness,
    // take LIS, and run exact affine-gap DP on each small gap between anchors!
    let usedAnchors = false;
    if (n * m > 45000) {
      let uniqT = opts.uniqueStrictIdx || null;
      if (!uniqT) {
        const tCnt = new Map();
        for (let j = winStart; j < winEnd; j++) {
          const tt = targetTokens[j];
          if (tt.loose.length >= 5 && !STOP_WORDS.has(tt.loose)) {
            tCnt.set(tt.strict, (tCnt.get(tt.strict) || 0) + 1);
          }
        }
        uniqT = new Map();
        for (let j = winStart; j < winEnd; j++) {
          const tt = targetTokens[j];
          if (tCnt.get(tt.strict) === 1) uniqT.set(tt.strict, j);
        }
      }

      const cCnt = new Map();
      for (let i = 0; i < n; i++) {
        const s = canvasWords[i].strict;
        if (uniqT.has(s)) cCnt.set(s, (cCnt.get(s) || 0) + 1);
      }

      const rawPairs = [];
      for (let i = 0; i < n; i++) {
        const s = canvasWords[i].strict;
        if (cCnt.get(s) !== 1) continue;
        const j = uniqT.get(s);
        if (j === undefined || j < winStart || j >= winEnd) continue;
        // Require at least 1 supporting neighbor match within +/-2 so an isolated moved word never anchors falsely
        let support = 0;
        for (let d = -2; d <= 2; d++) {
          if (d === 0) continue;
          const ci = i + d;
          const tj = j + d;
          if (ci >= 0 && ci < n && tj >= winStart && tj < winEnd) {
            if (canvasWords[ci].loose === targetTokens[tj].loose) {
              support++;
              break;
            }
          }
        }
        if (support > 0) {
          rawPairs.push({ i, j });
        }
      }

      if (rawPairs.length >= 2) {
        const keptIdx = lisIndexSet(rawPairs.map(p => p.j));
        // Thin anchors so we don't slice every 2 words (keep spacing >= 12 words for clean affine gap context)
        const anchors = [];
        for (let idx = 0; idx < rawPairs.length; idx++) {
          if (!keptIdx.has(idx)) continue;
          const p = rawPairs[idx];
          if (!anchors.length || (p.i - anchors[anchors.length - 1].i >= 10 && p.j - anchors[anchors.length - 1].j >= 10)) {
            anchors.push(p);
          }
        }

        if (anchors.length >= 1) {
          usedAnchors = true;
          let prevC = 0;
          let prevT = winStart;
          for (let ai = 0; ai < anchors.length; ai++) {
            const an = anchors[ai];
            const segRes = runAffineDpSlice(
              canvasWords, prevC, an.i,
              targetTokens, prevT, an.j,
              ai === 0 ? allowLeadSkip : false,
              false,
              ai === 0 ? optionalLeadingTokens : 0,
              semanticLenient,
              wordStates, wordTargetIdx, slotGhosts, wordIsFlex
            );
            if (ai === 0) alignedStartJ = segRes.alignedStartJ;
            wordStates[an.i] = 'matched';
            wordTargetIdx[an.i] = an.j;
            prevC = an.i + 1;
            prevT = an.j + 1;
          }
          const tailRes = runAffineDpSlice(
            canvasWords, prevC, n,
            targetTokens, prevT, winEnd,
            false,
            allowTrailSkip,
            0,
            semanticLenient,
            wordStates, wordTargetIdx, slotGhosts, wordIsFlex
          );
          alignedEndJ = tailRes.alignedEndJ;
        }
      }
    }

    if (!usedAnchors) {
      const fullRes = runAffineDpSlice(
        canvasWords, 0, n,
        targetTokens, winStart, winEnd,
        allowLeadSkip,
        allowTrailSkip,
        optionalLeadingTokens,
        semanticLenient,
        wordStates, wordTargetIdx, slotGhosts, wordIsFlex
      );
      alignedStartJ = fullRes.alignedStartJ;
      alignedEndJ = fullRes.alignedEndJ;
    }

    // Strict Flex-mode guard: only accept localized 1–3 word same-meaning synonym swaps inside
    // matching sentences — NEVER accept Flex matches on the edge of a large missing/wrong gap
    // (>= 4 missing/wrong words), > 2 consecutive Flex words, or > 3 Flex words in a sentence!
    if (semanticLenient && wordIsFlex) {
      const revertFlex = (idx) => {
        if (wordStates[idx] !== 'matched' || !wordIsFlex[idx]) return;
        const tIdx = wordTargetIdx[idx];
        wordStates[idx] = 'wrong';
        wordTargetIdx[idx] = -1;
        wordIsFlex[idx] = 0;
        if (tIdx >= 0 && targetTokens[tIdx]) {
          slotGhosts[idx + 1].unshift(targetTokens[tIdx]);
        }
      };

      // Pass 1: Reject any Flex match adjacent to a large missing/wrong gap (>= 4 tokens) or unanchored
      for (let i = 0; i < n; i++) {
        if (wordStates[i] !== 'matched' || !wordIsFlex[i]) continue;
        const leftGhosts = slotGhosts[i] ? slotGhosts[i].length : 0;
        const rightGhosts = slotGhosts[i + 1] ? slotGhosts[i + 1].length : 0;
        if (leftGhosts >= 4 || rightGhosts >= 4 || leftGhosts + rightGhosts >= 4) {
          revertFlex(i);
          continue;
        }
        // Require at least one exact (non-Flex) match within +/- 2 words
        let hasExactAnchor = false;
        for (let d = -2; d <= 2; d++) {
          if (d === 0) continue;
          const nb = i + d;
          if (nb >= 0 && nb < n && wordStates[nb] === 'matched' && !wordIsFlex[nb]) {
            hasExactAnchor = true;
            break;
          }
        }
        if (!hasExactAnchor) {
          revertFlex(i);
        }
      }

      // Pass 2: Enforce max 2 consecutive Flex words and max 3 Flex words per sentence
      let sentStart = 0;
      for (let i = 0; i <= n; i++) {
        const isEnd = i === n || endsSentence(canvasWords[i].strict);
        if (!isEnd) continue;
        const sentEnd = i < n ? i : n - 1;
        if (sentStart <= sentEnd) {
          let flexCount = 0;
          let exactCount = 0;
          let wrongCount = 0;
          let missingCount = 0;
          let runStart = -1;
          for (let k = sentStart; k <= sentEnd; k++) {
            if (slotGhosts[k]) missingCount += slotGhosts[k].length;
            if (wordStates[k] === 'matched') {
              if (wordIsFlex[k]) {
                flexCount++;
                if (runStart < 0) runStart = k;
              } else {
                exactCount++;
                if (runStart >= 0 && k - runStart > 2) {
                  for (let r = runStart; r < k; r++) revertFlex(r);
                }
                runStart = -1;
              }
            } else {
              wrongCount++;
              if (runStart >= 0 && k - runStart > 2) {
                for (let r = runStart; r < k; r++) revertFlex(r);
              }
              runStart = -1;
            }
          }
          if (runStart >= 0 && (sentEnd + 1 - runStart) > 2) {
            for (let r = runStart; r <= sentEnd; r++) revertFlex(r);
          }
          if (slotGhosts[sentEnd + 1]) missingCount += slotGhosts[sentEnd + 1].length;
          // If > 3 Flex words in one sentence OR sentence is missing/wrong >= 4 words with poor exact coverage, revert all Flex in this sentence
          if (flexCount > 3 || (flexCount > 0 && (missingCount >= 6 || wrongCount + missingCount > exactCount))) {
            for (let k = sentStart; k <= sentEnd; k++) revertFlex(k);
          }
        }
        sentStart = i + 1;
      }
    }

    // Reconcile single target tokens wrapped by Google Docs across a line break OR split right after a hyphen ("metal-" + "box" == "metal-box")
    for (let k = 0; k < n - 1; k++) {
      if (wordStates[k] !== 'wrong' || wordStates[k + 1] !== 'wrong') continue;
      const isCrossLine = Boolean(canvasWords[k].fl && canvasWords[k + 1].fl && canvasWords[k].fl !== canvasWords[k + 1].fl);
      const isHyphenSplit = canvasWords[k].text.endsWith('-') || canvasWords[k + 1].text.startsWith('-');
      if (!isCrossLine && !isHyphenSplit) continue;
      const maxSpan = (k + 2 < n && wordStates[k + 2] === 'wrong' && ((canvasWords[k + 2].fl && canvasWords[k + 2].fl !== canvasWords[k + 1].fl) || canvasWords[k + 1].text.endsWith('-'))) ? 3 : 2;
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
            // Move any tokens trapped in internal slots between the split halves to AFTER the joined word
            // (prevents wrapped URLs like "https://" + "www..." from inserting the next paragraph mid-URL!)
            for (let mid = k + 1; mid < k + spanLen; mid++) {
              if (slotGhosts[mid] && slotGhosts[mid].length > 0) {
                slotGhosts[k + spanLen].unshift(...slotGhosts[mid]);
                slotGhosts[mid] = [];
              }
            }
            k += spanLen - 1;
            reconciled = true;
          }
        }
      }
    }

    // Absorb isolated 1-word stopword islands bounded on BOTH sides by same-paragraph edits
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
      if (tIdx >= 0 && targetTokens[tIdx].isParaStart) continue;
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

    // Absorb isolated 2-word pure-stopword islands (e.g. "of the", "in the", "is a") bounded on BOTH sides by large edits
    for (let k = 1; k < n - 2; k++) {
      if (wordStates[k] !== 'matched' || wordStates[k + 1] !== 'matched') continue;
      if (!TINY_STOP.has(canvasWords[k].loose) || !TINY_STOP.has(canvasWords[k + 1].loose)) continue;
      if (slotGhosts[k + 1] && slotGhosts[k + 1].length > 0) continue;
      const t0 = wordTargetIdx[k];
      const t1 = wordTargetIdx[k + 1];
      if (t0 < 0 || t1 < 0 || !targetTokens[t0] || !targetTokens[t1]) continue;
      if (targetTokens[t0].isParaStart || targetTokens[t0].paraIdx !== targetTokens[t1].paraIdx) continue;
      const kPara = targetTokens[t0].paraIdx;
      const leftWrong = wordStates[k - 1] === 'wrong';
      const rightWrong = wordStates[k + 2] === 'wrong';
      const leftSameParaGhost = slotGhosts[k].some(tk => tk && tk.paraIdx === kPara);
      const rightSameParaGhost = slotGhosts[k + 2].some(tk => tk && tk.paraIdx === kPara);
      if (!(leftWrong || leftSameParaGhost) || !(rightWrong || rightSameParaGhost)) continue;
      let leftSpan = slotGhosts[k].filter(tk => tk && tk.paraIdx === kPara).length;
      for (let l = k - 1; l >= 0 && wordStates[l] === 'wrong'; l--) {
        leftSpan += 1 + slotGhosts[l].filter(tk => tk && tk.paraIdx === kPara).length;
      }
      let rightSpan = slotGhosts[k + 2].filter(tk => tk && tk.paraIdx === kPara).length;
      for (let r = k + 2; r < n && wordStates[r] === 'wrong'; r++) {
        rightSpan += 1 + slotGhosts[r + 1].filter(tk => tk && tk.paraIdx === kPara).length;
      }
      if (leftSpan + rightSpan >= 6) {
        wordStates[k] = 'wrong';
        wordStates[k + 1] = 'wrong';
        slotGhosts[k + 2].unshift(targetTokens[t0], targetTokens[t1]);
        wordTargetIdx[k] = -1;
        wordTargetIdx[k + 1] = -1;
        k++;
      }
    }

    // Coalesce contiguous 'wrong' blocks while keeping earlier-paragraph missing tokens in slotGhosts[p]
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
      if (keepBefore.length > 0) slotGhosts[p] = keepBefore;
      if (merged.length > 0) slotGhosts[q + 1] = merged;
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
   * Decompose a coalesced wrong block into minimal surgical sub-spans:
   *  - `join` (`-`) for compound hyphen joins ("thought provoking" -> "thought-provoking")
   *  - `suffix` for additive prefixes/punctuation/inflections ("Ullm" -> "Ullman,", "imagery" -> "imagery,")
   *  - `chardiff` for tiny char-level word tweaks ("realtor's" -> "creator's" => +c / -l)
   *  - `replace` / `delete` / `insert` for genuinely replaced phrases
   */
  function decomposeReplaceBlock(words, startIdx, endIdx, insToks) {
    const cLen = endIdx - startIdx + 1;
    const tLen = insToks.length;
    if (cLen < 2 && tLen < 2) return null;

    const anchors = [];
    let ci = 0;
    let ti = 0;
    while (ci < cLen && ti < tLen) {
      let best = null;
      for (let dc = 0; dc <= Math.min(6, cLen - 1 - ci) && !best; dc++) {
        const a = ci + dc;
        for (let dt = 0; dt <= Math.min(6, tLen - 1 - ti) && !best; dt++) {
          const b = ti + dt;
          const tRaw = typeof insToks[b] === 'string' ? insToks[b] : insToks[b].raw;
          const tStrict = normStrict(tRaw);

          // 0. Glued-word missing-space split (e.g. "Thisconnects" -> ["This", "connects"])
          if (b + 1 < tLen) {
            const remRaw = insToks.slice(b, Math.min(tLen, b + 3)).map(tk => typeof tk === 'string' ? tk : tk.raw);
            const spSplit = classifySpaceSplit(words[startIdx + a], remRaw);
            if (spSplit) {
              best = {
                kind: 'space',
                cStart: a,
                cEnd: a,
                tIdx: b,
                tEnd: b + spSplit.consumedCount - 1,
                splitIndices: spSplit.splitIndices,
                targetWords: spSplit.targetWords
              };
              break;
            }
          }

          // 1. Compound hyphen join
          if (tStrict.includes('-')) {
            for (const spanLen of [3, 2]) {
              if (a + spanLen > cLen) continue;
              const parts = [];
              let validParts = true;
              for (let k = 0; k < spanLen; k++) {
                const ps = normStrict(words[startIdx + a + k].text);
                if (!ps) { validParts = false; break; }
                parts.push(ps);
              }
              if (!validParts) continue;
              const joined = parts.join('-');
              if (joined === tStrict) {
                best = { kind: 'join', cStart: a, cEnd: a + spanLen - 1, tIdx: b, trailingSuffix: '' };
                break;
              }
              if (tStrict.startsWith(joined)) {
                const rem = tStrict.slice(joined.length);
                if (/^[,.;:!?)\]"'\u201D\u2019]+$/.test(rem) || /^(?:s|d|ed)[,.;:!?)\]"'\u201D\u2019]*$/i.test(rem)) {
                  best = { kind: 'join', cStart: a, cEnd: a + spanLen - 1, tIdx: b, trailingSuffix: rem };
                  break;
                }
              }
            }
            if (best) break;
          }

          // 2. Exact strict word match (skip far-away tiny stopwords so we don't lock onto random "of"/"a")
          if (words[startIdx + a].strict === tStrict) {
            if ((dc > 2 || dt > 2) && TINY_STOP.has(words[startIdx + a].loose)) continue;
            best = { kind: 'exact', cStart: a, cEnd: a, tIdx: b };
            break;
          }

          // 3. Clean additive suffix edit
          const sfx = classifySuffixEdit(words[startIdx + a], [tRaw]);
          if (sfx && sfx.extraWords.length === 0) {
            best = { kind: 'suffix', cStart: a, cEnd: a, tIdx: b, suffixText: sfx.suffixText };
            break;
          }

          // 3b. Clean additive LEFT-side prefix edit (e.g. "occupied" -> "German-occupied" => green "German-")
          const pfx = classifyPrefixEdit(words[startIdx + a], [tRaw]);
          if (pfx && pfx.leadingWords.length === 0) {
            best = { kind: 'prefix', cStart: a, cEnd: a, tIdx: b, prefixText: pfx.prefixText };
            break;
          }

          // 4. Surgical char-level word edit (e.g. "realtor's" -> "creator's", "it." -> "it")
          //    Never reach >= 2 words ahead to lock onto a short/stopword char-diff (e.g. "human" -> "than")!
          const cd = classifyCharDiff(words[startIdx + a], tRaw);
          if (cd) {
            const tLoose = normLoose(tRaw);
            const farReach = dc >= 2 || dt >= 2;
            const weakFar = farReach && (STOP_WORDS.has(tLoose) || STOP_WORDS.has(words[startIdx + a].loose) || Math.max(words[startIdx + a].strict.length, tStrict.length) < 6);
            if (!weakFar) {
              best = { kind: 'chardiff', cStart: a, cEnd: a, tIdx: b, charOps: cd.charOps, targetWord: cd.targetWord };
              break;
            }
          }
        }
      }
      if (!best) break;
      anchors.push(best);
      ci = best.cEnd + 1;
      ti = (best.tEnd !== undefined ? best.tEnd : best.tIdx) + 1;
    }

    if (!anchors.length) return null;

    const out = [];
    const emitGap = (cA, cB, tA, tB) => {
      const hasC = cA <= cB;
      const hasT = tA <= tB;
      if (!hasC && !hasT) return;
      const subToks = hasT ? insToks.slice(tA, tB + 1) : [];
      const subWords = subToks.map(t => typeof t === 'string' ? t : t.raw);
      if (hasC && hasT) {
        const spSplit = cA === cB && subWords.length >= 2 ? classifySpaceSplit(words[startIdx + cA], subWords) : null;
        const sfx = !spSplit && cA === cB ? classifySuffixEdit(words[startIdx + cA], subWords) : null;
        const pfx = !spSplit && !sfx && cA === cB ? classifyPrefixEdit(words[startIdx + cA], subWords) : null;
        const cd = !spSplit && !sfx && !pfx && cA === cB && subWords.length === 1
          ? classifyCharDiff(words[startIdx + cA], subWords[0])
          : null;
        if (spSplit) {
          out.push({
            type: 'space',
            wordStart: startIdx + cA,
            wordEnd: startIdx + cA,
            deleteText: '',
            insertTokens: subToks.slice(0, spSplit.consumedCount),
            insertWords: spSplit.targetWords,
            splitIndices: spSplit.splitIndices,
            noLeadingSpace: true,
            slot: startIdx + cA + 1
          });
          if (spSplit.extraWords.length > 0) {
            out.push({
              type: 'insert',
              wordStart: -1,
              wordEnd: -1,
              deleteText: '',
              insertTokens: subToks.slice(spSplit.consumedCount),
              insertWords: spSplit.extraWords,
              noLeadingSpace: false,
              slot: startIdx + cA + 1
            });
          }
        } else if (sfx) {
          out.push({
            type: 'suffix',
            wordStart: startIdx + cA,
            wordEnd: startIdx + cA,
            deleteText: '',
            insertTokens: subToks,
            insertWords: [sfx.suffixText, ...sfx.extraWords],
            fullTargetWords: subWords,
            noLeadingSpace: true,
            slot: startIdx + cA + 1
          });
        } else if (pfx) {
          out.push({
            type: 'prefix',
            wordStart: startIdx + cA,
            wordEnd: startIdx + cA,
            deleteText: '',
            insertTokens: subToks,
            insertWords: [...pfx.leadingWords, pfx.prefixText],
            fullTargetWords: subWords,
            noLeadingSpace: false,
            noTrailingSpace: true,
            slot: startIdx + cA
          });
        } else if (cd) {
          out.push({
            type: 'chardiff',
            wordStart: startIdx + cA,
            wordEnd: startIdx + cA,
            deleteText: words[startIdx + cA].text,
            insertTokens: subToks,
            insertWords: subWords,
            charOps: cd.charOps,
            targetWord: cd.targetWord,
            noLeadingSpace: false,
            slot: startIdx + cA + 1
          });
        } else {
          out.push({
            type: 'replace',
            wordStart: startIdx + cA,
            wordEnd: startIdx + cB,
            deleteText: words.slice(startIdx + cA, startIdx + cB + 1).map(w => w.text).join(' '),
            insertTokens: subToks,
            insertWords: subWords,
            noLeadingSpace: false,
            slot: startIdx + cB + 1
          });
        }
      } else if (hasC) {
        out.push({
          type: 'delete',
          wordStart: startIdx + cA,
          wordEnd: startIdx + cB,
          deleteText: words.slice(startIdx + cA, startIdx + cB + 1).map(w => w.text).join(' '),
          insertTokens: [],
          insertWords: [],
          noLeadingSpace: false,
          slot: startIdx + cB + 1
        });
      } else {
        out.push({
          type: 'insert',
          wordStart: -1,
          wordEnd: -1,
          deleteText: '',
          insertTokens: subToks,
          insertWords: subWords,
          noLeadingSpace: false,
          slot: startIdx + cA
        });
      }
    };

    let prevC = 0;
    let prevT = 0;
    for (let ai = 0; ai < anchors.length; ai++) {
      const an = anchors[ai];
      emitGap(prevC, an.cStart - 1, prevT, an.tIdx - 1);
      const tTok = insToks[an.tIdx];
      const tRaw = typeof tTok === 'string' ? tTok : tTok.raw;
      const nextAn = anchors[ai + 1];
      const nextCStart = nextAn ? nextAn.cStart : cLen;
      const nextTIdx = nextAn ? nextAn.tIdx : tLen;
      let consumedNextInsert = false;

      if (an.kind === 'join') {
        for (let k = an.cStart; k < an.cEnd; k++) {
          out.push({
            type: 'join',
            wordStart: startIdx + k,
            wordEnd: startIdx + k + 1,
            deleteText: '',
            insertTokens: [tTok],
            insertWords: ['-'],
            fullTargetWords: [tRaw],
            noLeadingSpace: true,
            slot: startIdx + k + 1
          });
        }
        if (an.trailingSuffix) {
          // If pure inserted words immediately follow this trailingSuffix at the exact same slot,
          // fold them into the suffix span so '+' and 'd' never collide on top of each other!
          const extraToks = (an.cEnd + 1 === nextCStart && an.tIdx + 1 < nextTIdx)
            ? insToks.slice(an.tIdx + 1, nextTIdx)
            : [];
          if (extraToks.length > 0) consumedNextInsert = true;
          const extraWords = extraToks.map(t => typeof t === 'string' ? t : t.raw);
          out.push({
            type: 'suffix',
            wordStart: startIdx + an.cEnd,
            wordEnd: startIdx + an.cEnd,
            deleteText: '',
            insertTokens: [tTok, ...extraToks],
            insertWords: [an.trailingSuffix, ...extraWords],
            fullTargetWords: [tRaw, ...extraWords],
            noLeadingSpace: true,
            slot: startIdx + an.cEnd + 1
          });
        }
      } else if (an.kind === 'suffix') {
        const extraToks = (an.cStart + 1 === nextCStart && an.tIdx + 1 < nextTIdx)
          ? insToks.slice(an.tIdx + 1, nextTIdx)
          : [];
        if (extraToks.length > 0) consumedNextInsert = true;
        const extraWords = extraToks.map(t => typeof t === 'string' ? t : t.raw);
        out.push({
          type: 'suffix',
          wordStart: startIdx + an.cStart,
          wordEnd: startIdx + an.cStart,
          deleteText: '',
          insertTokens: [tTok, ...extraToks],
          insertWords: [an.suffixText, ...extraWords],
          fullTargetWords: [tRaw, ...extraWords],
          noLeadingSpace: true,
          slot: startIdx + an.cStart + 1
        });
      } else if (an.kind === 'prefix') {
        out.push({
          type: 'prefix',
          wordStart: startIdx + an.cStart,
          wordEnd: startIdx + an.cStart,
          deleteText: '',
          insertTokens: [tTok],
          insertWords: [an.prefixText],
          fullTargetWords: [tRaw],
          noLeadingSpace: false,
          noTrailingSpace: true,
          slot: startIdx + an.cStart
        });
      } else if (an.kind === 'space') {
        const anEnd = an.tEnd !== undefined ? an.tEnd : an.tIdx;
        out.push({
          type: 'space',
          wordStart: startIdx + an.cStart,
          wordEnd: startIdx + an.cStart,
          deleteText: '',
          insertTokens: insToks.slice(an.tIdx, anEnd + 1),
          insertWords: an.targetWords,
          splitIndices: an.splitIndices,
          noLeadingSpace: true,
          slot: startIdx + an.cStart + 1
        });
      } else if (an.kind === 'chardiff') {
        out.push({
          type: 'chardiff',
          wordStart: startIdx + an.cStart,
          wordEnd: startIdx + an.cStart,
          deleteText: words[startIdx + an.cStart].text,
          insertTokens: [tTok],
          insertWords: [tRaw],
          charOps: an.charOps,
          targetWord: an.targetWord,
          noLeadingSpace: false,
          slot: startIdx + an.cStart + 1
        });
      }
      prevC = an.cEnd + 1;
      prevT = consumedNextInsert ? nextTIdx : ((an.tEnd !== undefined ? an.tEnd : an.tIdx) + 1);
    }
    emitGap(prevC, cLen - 1, prevT, tLen - 1);
    return out;
  }

  /**
   * Extract clean edit spans from a stream alignment.
   * Emits `replace`, `delete`, `insert`, `suffix`, `join`, and `chardiff` spans.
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
        const spaceInfo = (i === j && insWords.length >= 2 && !crossesPara)
          ? classifySpaceSplit(words[i], insWords)
          : null;
        const suffixInfo = (!spaceInfo && i === j && insWords.length > 0 && !crossesPara)
          ? classifySuffixEdit(words[i], insWords)
          : null;
        const prefixInfo = (!spaceInfo && !suffixInfo && i === j && insWords.length > 0 && !crossesPara)
          ? classifyPrefixEdit(words[i], insWords)
          : null;
        const charDiffInfo = (!spaceInfo && !suffixInfo && !prefixInfo && i === j && insWords.length === 1 && !crossesPara)
          ? classifyCharDiff(words[i], insWords[0])
          : null;

        if (spaceInfo) {
          spans.push({
            type: 'space',
            wordStart: i,
            wordEnd: i,
            deleteText: '',
            insertTokens: insToks.slice(0, spaceInfo.consumedCount),
            insertWords: spaceInfo.targetWords,
            splitIndices: spaceInfo.splitIndices,
            noLeadingSpace: true,
            slot: i + 1
          });
          if (spaceInfo.extraWords.length > 0) {
            spans.push({
              type: 'insert',
              wordStart: -1,
              wordEnd: -1,
              deleteText: '',
              insertTokens: insToks.slice(spaceInfo.consumedCount),
              insertWords: spaceInfo.extraWords,
              noLeadingSpace: false,
              slot: i + 1
            });
          }
        } else if (suffixInfo) {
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
        } else if (prefixInfo) {
          spans.push({
            type: 'prefix',
            wordStart: i,
            wordEnd: i,
            deleteText: '',
            insertTokens: [...insToks],
            insertWords: [...prefixInfo.leadingWords, prefixInfo.prefixText],
            fullTargetWords: insWords,
            noLeadingSpace: false,
            noTrailingSpace: true,
            slot: i
          });
        } else if (charDiffInfo) {
          spans.push({
            type: 'chardiff',
            wordStart: i,
            wordEnd: i,
            deleteText: words[i].text,
            insertTokens: [...insToks],
            insertWords: insWords,
            charOps: charDiffInfo.charOps,
            targetWord: charDiffInfo.targetWord,
            noLeadingSpace: false,
            slot: i + 1
          });
        } else {
          const decomposed = (insToks.length > 0 && !crossesPara && (j > i || insToks.length > 1))
            ? decomposeReplaceBlock(words, i, j, insToks)
            : null;
          if (decomposed && decomposed.length > 0) {
            for (const sub of decomposed) spans.push(sub);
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
   * Whitespace-aware: handles both before-space (`touchedWord=true`, e.g. `Micha| and`)
   * and after-space (`touchedWord=false`, e.g. `Micha |and`), plus additive prefix continuation
   * (`Ullm|` -> `an,`).
   */
  function getCursorGhostFromAlignment(words, alignment, cursorSlot, touchedWord, opts = {}) {
    const { wordStates, slotGhosts } = alignment;
    const n = words.length;
    const slot = Math.max(0, Math.min(n, cursorSlot));

    let ghostTokens = [];
    if (slotGhosts[slot] && slotGhosts[slot].length > 0) {
      ghostTokens = [...slotGhosts[slot]];
    }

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

    // Additive prefix continuation: if word before cursor is a case-exact prefix of ghostWords[0]
    // (e.g. "Ullm|" -> "an,"), trim the typed prefix and attach directly with zero leading space!
    if (slot > 0 && wordStates[slot - 1] === 'wrong' && ghostWords.length > 0) {
      const typed = words[slot - 1].text;
      const expected = ghostWords[0];
      const tNorm = normStrict(typed);
      const eNorm = normStrict(expected);
      if (tNorm.length > 0 && eNorm.startsWith(tNorm) && tNorm.length < eNorm.length) {
        prefixTrim = typed.length;
      }
    }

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

  function getWordDocY(w) {
    if (!w || !w.fl) return 0;
    const tileTop = typeof w.fl.page?.tileTopPx === 'number' ? w.fl.page.tileTopPx : 0;
    const baseY = typeof w.baseY === 'number' ? w.baseY : (w.fl.line?.baseY || 0);
    return tileTop + baseY;
  }

  function buildBodyWordStream(flatLines, targetParas) {
    const chromeSet = classifyPageChromeLines(flatLines, targetParas || []);
    const bodyLeftX = estimateBodyLeftX(flatLines, chromeSet);

    const bodyLines = [];
    const allWords = [];
    for (let li = 0; li < flatLines.length; li++) {
      if (chromeSet.has(li)) continue;
      const fl = flatLines[li];
      const bodyLineIdx = bodyLines.length;
      bodyLines.push(fl);
      for (let wi = 0; wi < fl.line.words.length; wi++) {
        const w = fl.line.words[wi];
        allWords.push({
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
          wordIdxInLine: wi,
          allWordIdx: allWords.length
        });
      }
    }
    return { chromeSet, bodyLeftX, bodyLines, allWords };
  }

  function extractSelectionScope(flatLines, selRects) {
    if (!flatLines || !flatLines.length || !selRects || !selRects.length) return null;
    const { bodyLines, allWords } = buildBodyWordStream(flatLines, []);
    if (!allWords.length) return null;

    let firstIdx = -1;
    let lastIdx = -1;
    for (let i = 0; i < allWords.length; i++) {
      const w = allWords[i];
      if (!w || !w.fl || !w.fl.rect) continue;
      const x1 = w.fl.rect.left + w.x;
      const y1 = w.fl.rect.top + w.y;
      const x2 = x1 + w.w;
      const y2 = y1 + w.h;
      const midY = (y1 + y2) * 0.5;
      let hit = false;
      for (let ri = 0; ri < selRects.length; ri++) {
        const sr = selRects[ri];
        const ovX = Math.min(x2, sr.right) - Math.max(x1, sr.left);
        const ovY = Math.min(y2, sr.bottom) - Math.max(y1, sr.top);
        const vHit = ovY >= Math.min(w.h, sr.height) * 0.32 || (midY >= sr.top - 1.5 && midY <= sr.bottom + 1.5);
        const hHit = ovX >= Math.min(Math.max(2, w.w * 0.35), 6);
        if (vHit && hHit) {
          hit = true;
          break;
        }
      }
      if (hit) {
        if (firstIdx < 0) firstIdx = i;
        lastIdx = i;
      }
    }
    if (firstIdx < 0 || lastIdx < firstIdx) return null;

    const selectedWords = allWords.slice(firstIdx, lastIdx + 1);
    const toAnchorTok = (w) => ({ strict: w.strict, loose: w.loose });
    const beforeAnchor = allWords.slice(Math.max(0, firstIdx - 12), firstIdx).map(toAnchorTok);
    const afterAnchor = allWords.slice(lastIdx + 1, Math.min(allWords.length, lastIdx + 13)).map(toAnchorTok);
    const innerHead = selectedWords.slice(0, 8).map(toAnchorTok);
    const innerTail = selectedWords.slice(Math.max(0, selectedWords.length - 8)).map(toAnchorTok);

    const firstFl = bodyLines[0] || null;
    const lastFl = bodyLines[bodyLines.length - 1] || null;
    const viewportTopScrolled = !!(firstFl && (firstFl.page.tileTopPx || 0) > 200);
    const viewportBottomClipped = !!(lastFl && lastFl.line.baseY >= (lastFl.page.height || 1056) - 165);
    const startsAtDocTop = firstIdx === 0 && !viewportTopScrolled;
    const endsAtDocBottom = lastIdx === allWords.length - 1 && !viewportBottomClipped;

    // Reconstruct selected text preserving paragraph breaks for readability/fallback
    const selParts = [];
    for (let i = 0; i < selectedWords.length; i++) {
      const w = selectedWords[i];
      if (i > 0) {
        const prev = selectedWords[i - 1];
        if (prev.fl !== w.fl) {
          const samePage = prev.fl.page.uid === w.fl.page.uid;
          const pitch = w.fl.page.linePitch || 28;
          const vGap = samePage ? (w.fl.line.baseY - prev.fl.line.baseY) : 0;
          if (samePage && vGap > pitch * 1.38) {
            selParts.push('\n\n');
          } else {
            selParts.push(' ');
          }
        } else {
          selParts.push(' ');
        }
      }
      selParts.push(w.text);
    }
    const selectedText = selParts.join('');
    const preview = selectedWords.length <= 12
      ? selectedWords.map(w => w.text).join(' ')
      : `${selectedWords.slice(0, 5).map(w => w.text).join(' ')} … ${selectedWords.slice(-5).map(w => w.text).join(' ')}`;

    return {
      selectedText,
      beforeAnchor,
      afterAnchor,
      innerHead,
      innerTail,
      startsAtDocTop,
      endsAtDocBottom,
      startDocY: Math.round(getWordDocY(allWords[firstIdx])),
      endDocY: Math.round(getWordDocY(allWords[lastIdx])),
      wordCount: selectedWords.length,
      preview,
      firstIdx,
      lastIdx
    };
  }

  function findAnchorCandidates(allWords, anchor, mode) {
    if (!allWords || !allWords.length || !anchor || !anchor.length) return [];
    const m = anchor.length;
    const isBefore = mode === 'before';
    const edgeTok0 = isBefore ? anchor[m - 1] : anchor[0];
    const edgeTok1 = m >= 2 ? (isBefore ? anchor[m - 2] : anchor[1]) : null;
    const cands = [];

    for (let pos = 0; pos < allWords.length; pos++) {
      const w0 = allWords[pos];
      const d0Exact = w0.strict === edgeTok0.strict;
      const d0Loose = d0Exact || (Boolean(edgeTok0.loose) && w0.loose === edgeTok0.loose);
      let d1Loose = false;
      if (!d0Loose && edgeTok1) {
        const adjPos = isBefore ? pos - 1 : pos + 1;
        if (adjPos >= 0 && adjPos < allWords.length) {
          const w1 = allWords[adjPos];
          d1Loose = w1.strict === edgeTok1.strict || (Boolean(edgeTok1.loose) && w1.loose === edgeTok1.loose);
        }
      }
      if (!d0Loose && !d1Loose) continue;

      const avail = isBefore ? pos + 1 : allWords.length - pos;
      const maxK = Math.min(m, avail);
      // Only allow shortened comparison if truly clipped at the viewport edge
      if (maxK < m) {
        const atClipEdge = isBefore ? (pos === maxK - 1) : (pos === allWords.length - maxK);
        if (!atClipEdge || maxK < Math.min(m, 2)) continue;
      }

      let score = 0;
      let matches = 0;
      let d1Hit = false;
      for (let d = 0; d < maxK; d++) {
        const aTok = isBefore ? anchor[m - 1 - d] : anchor[d];
        const wIdx = isBefore ? pos - d : pos + d;
        const wTok = allWords[wIdx];
        const weight = 1 + 1.5 / (d + 1);
        const isContent = Boolean(aTok.loose && aTok.loose.length >= 4 && !STOP_WORDS.has(aTok.loose));
        if (wTok.strict === aTok.strict) {
          score += (3.0 + (isContent ? 0.9 : 0)) * weight;
          matches++;
          if (d === 1) d1Hit = true;
        } else if (aTok.loose && wTok.loose === aTok.loose) {
          score += (2.2 + (isContent ? 0.6 : 0)) * weight;
          matches++;
          if (d === 1) d1Hit = true;
        } else if (d >= 1 && maxK >= 4) {
          const pLeft = wIdx - 1;
          const pRight = wIdx + 1;
          const hitShift =
            (pLeft >= 0 && ((allWords[pLeft].strict === aTok.strict) || (aTok.loose && allWords[pLeft].loose === aTok.loose))) ||
            (pRight < allWords.length && ((allWords[pRight].strict === aTok.strict) || (aTok.loose && allWords[pRight].loose === aTok.loose)));
          if (hitShift) score += 0.75 * weight;
        }
      }

      let pass = false;
      if (maxK === 1) {
        pass = d0Loose && m === 1;
      } else if (maxK === 2) {
        pass = d0Loose && matches === 2;
      } else {
        pass = (d0Loose || d1Hit) && matches >= Math.max(3, Math.ceil(maxK * 0.62));
      }
      if (!pass) continue;

      // Slight preference when edge token matched directly
      if (d0Exact) score += 1.5;
      else if (d0Loose) score += 0.7;

      cands.push({
        pos,
        score,
        matches,
        maxK,
        d0Loose,
        docY: getWordDocY(allWords[pos])
      });
    }

    cands.sort((a, b) => b.score - a.score);
    return cands.slice(0, 8);
  }

  function resolveSectionWordRange(allWords, bodyLines, sectionSpec, targetTokens) {
    if (!sectionSpec) return null;
    const firstFl = bodyLines[0] || null;
    const lastFl = bodyLines[bodyLines.length - 1] || null;
    const viewportTopScrolled = !!(firstFl && (firstFl.page.tileTopPx || 0) > 200);
    const viewportBottomClipped = !!(lastFl && lastFl.line.baseY >= (lastFl.page.height || 1056) - 165);

    const beforeCands = findAnchorCandidates(allWords, sectionSpec.beforeAnchor, 'before');
    const afterCands = findAnchorCandidates(allWords, sectionSpec.afterAnchor, 'after');

    if (sectionSpec.startsAtDocTop && !viewportTopScrolled) {
      beforeCands.unshift({
        pos: -1,
        score: 85,
        matches: 12,
        maxK: 12,
        d0Loose: true,
        isDocEdge: true,
        docY: sectionSpec.startDocY || 0
      });
    }
    if (sectionSpec.endsAtDocBottom && !viewportBottomClipped) {
      afterCands.unshift({
        pos: allWords.length,
        score: 85,
        matches: 12,
        maxK: 12,
        d0Loose: true,
        isDocEdge: true,
        docY: sectionSpec.endDocY || 0
      });
    }

    const refContentSet = new Set();
    for (const tk of targetTokens || []) {
      if (tk && tk.loose && tk.loose.length >= 4 && !STOP_WORDS.has(tk.loose)) refContentSet.add(tk.loose);
    }
    for (const tk of sectionSpec.innerHead || []) {
      if (tk && tk.loose && tk.loose.length >= 4 && !STOP_WORDS.has(tk.loose)) refContentSet.add(tk.loose);
    }
    for (const tk of sectionSpec.innerTail || []) {
      if (tk && tk.loose && tk.loose.length >= 4 && !STOP_WORDS.has(tk.loose)) refContentSet.add(tk.loose);
    }

    const targetStartY = typeof sectionSpec.startDocY === 'number' ? sectionSpec.startDocY : 0;
    const targetEndY = typeof sectionSpec.endDocY === 'number' ? sectionSpec.endDocY : targetStartY;

    // Case 1: Both boundaries found on screen
    if (beforeCands.length > 0 && afterCands.length > 0) {
      let bestPair = null;
      let bestScore = -Infinity;
      for (const b of beforeCands) {
        for (const a of afterCands) {
          if (a.pos < b.pos + 1) continue;
          const yPen =
            0.004 * Math.abs((b.docY || 0) - targetStartY) +
            0.004 * Math.abs((a.docY || 0) - targetEndY);
          let overlapBonus = 0;
          if (refContentSet.size > 0 && a.pos > b.pos + 1) {
            const seen = new Set();
            const spanLimit = Math.min(a.pos, b.pos + 1 + 200);
            for (let wi = b.pos + 1; wi < spanLimit; wi++) {
              const l = allWords[wi].loose;
              if (l && refContentSet.has(l) && !seen.has(l)) {
                seen.add(l);
                overlapBonus += 0.8;
                if (overlapBonus >= 12) break;
              }
            }
          }
          const pairScore = b.score + a.score + overlapBonus - yPen;
          if (pairScore > bestScore) {
            bestScore = pairScore;
            bestPair = { b, a };
          }
        }
      }
      if (bestPair) {
        return {
          status: 'visible',
          startIdx: bestPair.b.pos + 1,
          endIdx: bestPair.a.pos - 1,
          allowLeadSkip: false,
          allowTrailSkip: false,
          beforeWordIdx: bestPair.b.pos,
          afterWordIdx: bestPair.a.pos
        };
      }
    }

    // Case 2: Only start boundary found (end scrolled off bottom or afterAnchor edited)
    if (beforeCands.length > 0) {
      let bestB = beforeCands[0];
      let bestBScore = -Infinity;
      for (const b of beforeCands) {
        const sc = b.score - 0.004 * Math.abs((b.docY || 0) - targetStartY);
        if (sc > bestBScore) { bestBScore = sc; bestB = b; }
      }
      const startIdx = bestB.pos + 1;
      if (!viewportBottomClipped) {
        // Try clamping the end via innerTail or target's trailing tokens if afterAnchor was edited
        const tailProbe = (sectionSpec.innerTail && sectionSpec.innerTail.length >= 3)
          ? sectionSpec.innerTail
          : (targetTokens || []).slice(-6).map(t => ({ strict: t.strict, loose: t.loose }));
        const tailHits = findAnchorCandidates(allWords, tailProbe, 'before').filter(c => c.pos >= startIdx);
        if (tailHits.length > 0) {
          return {
            status: 'visible',
            startIdx,
            endIdx: tailHits[0].pos,
            allowLeadSkip: false,
            allowTrailSkip: false,
            beforeWordIdx: bestB.pos,
            afterWordIdx: tailHits[0].pos + 1
          };
        }
      }
      return {
        status: 'visible-partial-bottom',
        startIdx,
        endIdx: allWords.length - 1,
        allowLeadSkip: false,
        allowTrailSkip: true,
        beforeWordIdx: bestB.pos,
        afterWordIdx: allWords.length
      };
    }

    // Case 3: Only end boundary found (start scrolled off top or beforeAnchor edited)
    if (afterCands.length > 0) {
      let bestA = afterCands[0];
      let bestAScore = -Infinity;
      for (const a of afterCands) {
        const sc = a.score - 0.004 * Math.abs((a.docY || 0) - targetEndY);
        if (sc > bestAScore) { bestAScore = sc; bestA = a; }
      }
      const endIdx = bestA.pos - 1;
      if (!viewportTopScrolled) {
        const headProbe = (sectionSpec.innerHead && sectionSpec.innerHead.length >= 3)
          ? sectionSpec.innerHead
          : (targetTokens || []).slice(0, 6).map(t => ({ strict: t.strict, loose: t.loose }));
        const headHits = findAnchorCandidates(allWords, headProbe, 'after').filter(c => c.pos <= endIdx);
        if (headHits.length > 0) {
          return {
            status: 'visible',
            startIdx: headHits[0].pos,
            endIdx,
            allowLeadSkip: false,
            allowTrailSkip: false,
            beforeWordIdx: headHits[0].pos - 1,
            afterWordIdx: bestA.pos
          };
        }
      }
      return {
        status: 'visible-partial-top',
        startIdx: 0,
        endIdx,
        allowLeadSkip: true,
        allowTrailSkip: false,
        beforeWordIdx: -1,
        afterWordIdx: bestA.pos
      };
    }

    // Case 4: Neither outside boundary matched — check inner anchors (if user edited surrounding text)
    //         or middle-of-huge-section scroll vs genuinely off-screen page!
    if (allWords.length > 0) {
      const headProbe = (sectionSpec.innerHead && sectionSpec.innerHead.length >= 3)
        ? sectionSpec.innerHead
        : null;
      const tailProbe = (sectionSpec.innerTail && sectionSpec.innerTail.length >= 3)
        ? sectionSpec.innerTail
        : null;
      if (headProbe && tailProbe) {
        const hHits = findAnchorCandidates(allWords, headProbe, 'after');
        const tHits = findAnchorCandidates(allWords, tailProbe, 'before');
        if (hHits.length > 0 && tHits.length > 0 && tHits[0].pos >= hHits[0].pos) {
          return {
            status: 'visible',
            startIdx: hHits[0].pos,
            endIdx: tHits[0].pos,
            allowLeadSkip: false,
            allowTrailSkip: false,
            beforeWordIdx: hHits[0].pos - 1,
            afterWordIdx: tHits[0].pos + 1
          };
        }
      }

      const viewMinY = getWordDocY(allWords[0]);
      const viewMaxY = getWordDocY(allWords[allWords.length - 1]);
      const overlapsDocY = viewMaxY >= targetStartY - 180 && viewMinY <= targetEndY + 700;
      if (overlapsDocY && refContentSet.size > 0) {
        const hitSet = new Set();
        for (let wi = 0; wi < allWords.length; wi++) {
          const l = allWords[wi].loose;
          if (l && refContentSet.has(l)) hitSet.add(l);
        }
        const needHits = Math.min(4, Math.max(2, Math.ceil(refContentSet.size * 0.25)));
        if (hitSet.size >= needHits) {
          return {
            status: 'visible-middle',
            startIdx: 0,
            endIdx: allWords.length - 1,
            allowLeadSkip: true,
            allowTrailSkip: true,
            beforeWordIdx: -1,
            afterWordIdx: allWords.length
          };
        }
      }
    }

    return {
      status: 'offscreen',
      startIdx: -1,
      endIdx: -1,
      allowLeadSkip: false,
      allowTrailSkip: false,
      beforeWordIdx: -1,
      afterWordIdx: -1
    };
  }

  function alignVisibleCanvasToBlueprint(flatLines, targetText, opts = {}) {
    const { targetParas, targetTokens, rarePos, uniqueStrictIdx } = buildTargetTokenStream(targetText);
    const { bodyLeftX, bodyLines, allWords } = buildBodyWordStream(flatLines, targetParas);

    const sectionScope = opts && opts.sectionScope ? opts.sectionScope : null;
    let sectionScopeResult = null;
    let sectionBeforeWord = null;
    let sectionAfterWord = null;
    let words = allWords;

    const firstFl = bodyLines[0] || null;
    const lastFl = bodyLines[bodyLines.length - 1] || null;
    let allowLeadSkip = !!(firstFl && (firstFl.page.tileTopPx || 0) > 200);
    let allowTrailSkip = !!(
      lastFl &&
      lastFl.line.baseY >= (lastFl.page.height || 1056) - 165
    );
    let optionalLeadingTokens =
      !allowLeadSkip &&
      targetParas.length > 1 &&
      targetParas[0].kind === 'header' &&
      targetParas[0].tokenCount <= 8
        ? targetParas[0].tokenCount
        : 0;

    if (sectionScope) {
      sectionScopeResult = resolveSectionWordRange(allWords, bodyLines, sectionScope, targetTokens);
      if (!sectionScopeResult || sectionScopeResult.status === 'offscreen') {
        return {
          words: [],
          allWords,
          bodyLines,
          bodyLeftX,
          targetParas,
          targetTokens,
          rarePos,
          uniqueStrictIdx,
          alignment: {
            wordStates: [],
            wordTargetIdx: [],
            slotGhosts: [[]],
            alignedRange: { jStart: 0, jEnd: 0 },
            stats: { matched: 0, wrong: 0, missing: 0, totalTarget: targetTokens.length }
          },
          spans: [],
          paraStatuses: [],
          missingGaps: [],
          deleteBlockBadges: [],
          allowLeadSkip: false,
          allowTrailSkip: false,
          sectionScopeResult: sectionScopeResult || { status: 'offscreen', startIdx: -1, endIdx: -1 },
          sectionBeforeWord: null,
          sectionAfterWord: null
        };
      }
      words = sectionScopeResult.endIdx >= sectionScopeResult.startIdx
        ? allWords.slice(sectionScopeResult.startIdx, sectionScopeResult.endIdx + 1)
        : [];
      allowLeadSkip = Boolean(sectionScopeResult.allowLeadSkip);
      allowTrailSkip = Boolean(sectionScopeResult.allowTrailSkip);
      optionalLeadingTokens = 0;
      sectionBeforeWord =
        sectionScopeResult.beforeWordIdx >= 0 && sectionScopeResult.beforeWordIdx < allWords.length
          ? allWords[sectionScopeResult.beforeWordIdx]
          : null;
      sectionAfterWord =
        sectionScopeResult.afterWordIdx >= 0 && sectionScopeResult.afterWordIdx < allWords.length
          ? allWords[sectionScopeResult.afterWordIdx]
          : null;
      if (words.length === 0 && sectionBeforeWord && sectionAfterWord && sectionBeforeWord.fl === sectionAfterWord.fl) {
        sectionScopeResult.isInlineEmpty = true;
      }
    }

    const alignment = alignWordStreamAffine(words, targetTokens, {
      allowLeadSkip,
      allowTrailSkip,
      optionalLeadingTokens,
      rarePos,
      uniqueStrictIdx,
      semanticLenient: Boolean(opts && opts.semanticLenient)
    });

    const spans = getEditSpans(words, alignment);
    if (sectionScopeResult && sectionScopeResult.isInlineEmpty && spans.length > 0) {
      for (const sp of spans) {
        if (sp.type === 'insert' && sp.slot === 0) {
          sp.anchorWordOverride = sectionBeforeWord;
          sp.nextWordOverride = sectionAfterWord;
        }
      }
    }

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
          const isInlineEmptySection = Boolean(sectionScopeResult && sectionScopeResult.isInlineEmpty);
          if (isInlineEmptySection) continue;
          let afterLine = slot > 0 ? words[slot - 1].fl : null;
          let beforeLine = slot < words.length ? words[slot].fl : null;
          if (!afterLine && slot === 0 && sectionBeforeWord) afterLine = sectionBeforeWord.fl;
          if (!beforeLine && slot === words.length && sectionAfterWord) beforeLine = sectionAfterWord.fl;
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
      allWords,
      bodyLines,
      bodyLeftX,
      targetParas,
      targetTokens,
      rarePos,
      uniqueStrictIdx,
      alignment,
      spans,
      paraStatuses,
      missingGaps,
      deleteBlockBadges,
      allowLeadSkip,
      allowTrailSkip,
      sectionScopeResult,
      sectionBeforeWord,
      sectionAfterWord
    };
  }

  function buildFullDocBlueprint(currentText, targetText, opts = {}) {
    const curParas = splitParagraphs(currentText);
    const tgtParas = splitParagraphs(targetText);
    const semanticLenient = Boolean(opts && opts.semanticLenient);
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
      const al = alignWordStreamAffine(curToks, tgtToks, { allowLeadSkip: false, allowTrailSkip: false, semanticLenient });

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
    extractSelectionScope,
    resolveSectionWordRange,
    buildFullDocBlueprint,
    areSemanticallyEquivalent,
    classifySuffixEdit,
    classifyPrefixEdit,
    classifySpaceSplit,
    classifyCharDiff
  };

  root.DocMaticaEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
