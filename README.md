# 🧱 DocMatica

**A Minecraft Litematica-style schematic overlay for Google Docs.**

DocMatica projects a live, read-only target blueprint directly onto Google Docs’ HTML5 `<canvas>` editor (`canvas.kix-canvas-tile-content`)—so you can click, highlight, delete, and type naturally on your real document while seeing exactly what to remove, replace, or insert with seamless in-canvas reflow previews.

> **Strictly read-only:** DocMatica never mutates your Google Doc or hijacks your keyboard. Everything runs 100% locally in your browser with zero external network calls.

![DocMatica Live Demo](assets/demo.gif)

---

## ✨ Features

- **Real In-Canvas Reflow Expansion (Hover & Live Typing):**
  - **Hover over any replace (`›`), insert/suffix (`+`), or missing-paragraph gap** — or place your blinking cursor to type — and the target text **expands directly inside Google Docs’ canvas**, smoothly pushing following words onto wrapped lines (preserving native Google Docs italics, bold, kerning, and comment highlights via Retina canvas blitting) and shifting lower paragraphs, badges, and edit markers in 60fps lockstep.
  - **Click-safe by design:** expansions always open *after* the hovered anchor and collapse immediately on `mousedown` or drag-selection so clicks always land on real Google Docs coordinates.
- **Traffic-Light Edit Grammar & Compound Decomposition:**
  - **Pure deletes** show **red** strikethrough (with a subtle hover `Delete` pill).
  - **Replacements** show **orange** highlight + orange strikethrough + dotted orange underline + orange `›` pip (and warm orange in-canvas replacement previews, with a transparent corridor so your blinking cursor is never hidden).
  - **Additions** show **green** `+` ticks for phrases & missing paragraphs, and direct inline **green** `-` / `,` glyphs for missing hyphens (`thought provoking` → `thought-provoking`) and trailing punctuation (`imagery` → `imagery,`).
  - **Already-matched paragraphs stay completely clean** — progress badges (`%`, `0%`, `− Del`) only appear on paragraphs that still have edits.
- **Semantic Leniency (`Flex` / `Alt+L`):**
  - Toggle **Flex** in the toolbar to allow natural local synonyms (e.g. `fields` ≈ `dimensions`, `shows` ≈ `demonstrates`, `however` ≈ `yet`) without red/orange flagging; toggle off anytime for strict word-for-word matching.
- **Reflective Pacing & Thinking Beats (`Pace` / `Alt+P`):**
  - **Clause-by-clause reveal + inline thinking ring:** Unfolds one natural phrase or clause (~4–8 words) at a time with a subtle `···` horizon cue, then displays a quiet inline circular countdown ring (`Think · 4s` / `Pause · 5s`, varied Natural cadence) beside your cursor between phrases and sentences (click the ring or press `Alt+Space` anytime to continue early).
  - **Paragraph reread checkpoint:** After completing a paragraph, surfaces a calm top-center review pill (`Reread Para N · check flow · 11s · Skip`) so you can skim and check flow before advancing.
  - **Toolbar cadence dot:** A subtle breathing dot inside the `Pace` toggle softly reflects resting/thinking (graphite), steady drafting (green), active thinking beat (blue), or a long uninterrupted burst (amber). Toggle `Pace` on/off anytime per document.
- **Zero-Regex Stream-DP Diff Engine (`v3.2`):**
  - Aligns all visible canvas word boxes across mounted pages directly against the flattened blueprint token stream in a single typed-array weighted affine-gap DP pass (`< 4ms`)—no brittle paragraph-splitting regexes, seamless cross-page paragraph flow, geometric header/footer chrome filtering, content-word weighting over stopwords, typo/plural pairing, cross-line URL/hyphen reconciliation, and automatic missing-paragraph gap markers with char-1 typing on blank lines.
- **Scroll-Anchored at 120Hz & Multi-Account Ready:**
  - Overlays mount inside `.kix-appview-editor` (`#docmatica-scroll-host`) so fast scrolling tracks on the GPU compositor thread with zero drift.
  - Full support for both `/document/d/...` and multi-account `/document/u/<n>/d/...` URLs (including per-doc blueprint storage and popup controls) with triple-fallback MAIN-world hook injection (`world: "MAIN"` + `content/hook-loader.js` + `background.js` `chrome.scripting` fallback).
- **Three Instant View Modes (`Alt+V`) + One-Click Dismiss (`×` / `Tools → Diagram`):**
  - **Edit** — Pixel-locked tracing & in-canvas reflow overlay directly over your real Google Doc.
  - **Preview** — Clean 100% opaque paper view showing matched words in solid black ink and remaining edits in shaded graphite, synced live as you type.
  - **Off** — Hides the overlay cleanly in one keypress.
  - **Dismiss to Tools Menu (`×`)** — Click `×` on the floating toolbar to hide both the toolbar and overlay completely (persisted per document); reopen anytime from Google Docs’ **Tools → Diagram** menu item right under **Linked objects**.
- **Smart Navigation & Feedback:**
  - **`Next` (`Alt+N`)** jumps straight to the next unfinished edit and pulses a hairline focus frame around it.
  - **Smart Move Detection (`Moves`)** detects relocated paragraphs so you can cut-and-paste instead of retyping.
  - **Live `%` progress meter** + clickable per-paragraph copy badges + quiet `✓` completion pulse.

---

## 📸 Screenshots

| Live Edit (Initial Blueprint) | Inline Ghost Text at Cursor | Updated View (`Alt+V`) |
| :---: | :---: | :---: |
| ![Live Edit](assets/screenshot-live-edit.png) | ![Inline Ghost](assets/screenshot-inline-ghost.png) | ![Updated View](assets/screenshot-updated-view.png) |

---

## 🚀 Install (Chrome / Brave / Arc / Edge)

1. Clone or download this repository:
   ```bash
   git clone https://github.com/nickita-khylkouski/docmatica.git
   ```
2. Open `chrome://extensions` and enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the cloned `docmatica/` folder.
4. Open any Google Doc (`https://docs.google.com/document/d/...` or `.../u/0/d/...`) and click **Blueprint** in the top floating bar to paste your target draft (stored locally per document via `chrome.storage.local`).

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Alt + V` | Cycle **Edit** → **Preview** → **Off** |
| `Alt + N` | Jump to the next unfinished edit |
| `Alt + P` | Toggle **Reflective Pacing** on / off |
| `Alt + L` | Toggle **Semantic Leniency (`Flex`)** on / off |
| `Alt + Space` | Skip an active thinking pause or reread beat early |

---

## 🧠 How It Works Under the Hood

Modern Google Docs renders documents onto recycled `<canvas class="kix-canvas-tile-content">` tiles rather than standard DOM text nodes. DocMatica handles this cleanly across MV3 worlds:

1. **Resilient MAIN-World Canvas 2D Hook (`content/canvas-hook.js`, `content/hook-loader.js`, `background.js`):**
   - Intercepts `CanvasRenderingContext2D.prototype.fillText`, `clearRect`, `fillRect`, `drawImage`, and the full Canvas 2D clip stack (`save` / `restore` / `beginPath` / `rect` / `roundRect` / `moveTo` / `lineTo` / `clip` + `Path2D`) with permissive dirty-band clip acceptance so partial repaints only update the changed band.
   - Strips Google Docs’ invisible Unicode bidi control wrappers (`\u202D` / `\u202C`), preserves Retina kerning-adjacent glyph draws, computes normalized per-word CSS typography and line-level dominant non-italic fonts, handles cross-page canvas DOM recycling, explicitly ignores DocMatica’s own internal compositor canvases, and publishes measured word boxes on a 0ms microtask via dual `CustomEvent` + `postMessage` IPC.
   - If a tab was already open before install/reload or a browser ignores manifest `world: "MAIN"`, `content/hook-loader.js` and `background.js` (`chrome.scripting.executeScript`) inject the hook automatically and recover page text on demand.
2. **Zero-Regex Semi-Global Weighted Affine-Gap Stream-DP Engine (`engine/diff-engine.js`):**
   - Aligns all visible canvas word boxes across mounted pages directly against the flattened target token stream in a single typed-array DP pass (`Int32Array` + compact `Uint8Array` traceback), eliminating brittle paragraph-splitting regexes.
   - Weights content words over stopwords against affine gap-open penalties, penalizes cross-sentence loose mismatches, pairs typos/plurals in place via O(1)-prefiltered edit-distance scoring, reconciles line-wrapped URLs/hyphens, classifies pure punctuation/inflection edits as `suffix` spans (`noLeadingSpace: true`), and detects completely missing paragraphs for blank-gap markers.
3. **Scroll-Anchored 120Hz In-Canvas Reflow Overlay (`content/overlay.js`):**
   - Mounts a `pointer-events: none` Shadow DOM host (`#docmatica-scroll-host`) inside `.kix-appview-editor` so overlays scroll natively on the GPU compositor thread.
   - Composites Retina in-canvas reflow previews (`<canvas class="dm-expand-canvas">`) directly over the active page on hover or cursor focus, coalescing following words into horizontal blit strips from `kixCanvas` while animating downstream overlays and badges in lockstep with `translate3d`.

---

## 📄 License

[MIT](LICENSE)
