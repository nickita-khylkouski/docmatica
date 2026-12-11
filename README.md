# 🧱 DocMatica

**A Minecraft Litematica-style schematic overlay for Google Docs.**

DocMatica projects a live, read-only target blueprint directly onto Google Docs’ HTML5 `<canvas>` editor (`canvas.kix-canvas-tile-content`)—so you can click, highlight, delete, and type naturally on your real document while seeing exactly what to delete (red) and what to type next (baseline-locked translucent cyan ghost text).

> **Strictly read-only:** DocMatica never mutates your Google Doc or hijacks your keyboard. Everything runs 100% locally in your browser with zero external network calls.

![DocMatica Live Demo](assets/demo.gif)

---

## ✨ Features

- **Real In-Canvas Reflow Expansion (Hover & Typing):**
  - **Hover over any replace (`›`) or insert/suffix (`+`)** — or place your cursor to type — and the target text **expands directly inside Google Docs’ canvas**, pushing following words onto wrapped lines (preserving native Google Docs italics, bold, kerning, and comment highlights via Retina canvas blitting) and shifting lower paragraphs and markers in lockstep with zero floating overlay collisions.
  - **Distinct edit cues:** pure deletes show red strikethrough (with a hover `Delete` pill); replacements show red strikethrough + dotted blue underline + blue `›` pip; pure insertions and missing punctuation/suffixes show crisp blue `+` ticks; already-matched paragraphs stay completely clutter-free.
  - **Scroll-anchored at 120Hz:** overlays mount inside `.kix-appview-editor` so fast scrolling has zero lag or vertical drift, with multi-account (`/document/u/<n>/d/...`) support and resilient MAIN-world hook injection.
- **Weighted Affine-Gap Diff Engine (`engine/diff-engine.js`):**
  - 2-state Gotoh affine-gap DP weights content words over stopwords, penalizes gap opens and sentence-boundary mismatches so stray `"the"`/`"of"`/`"and"` matches never fragment rewrites, pairs typos/plurals in place, and classifies pure punctuation/inflection suffixes cleanly.
- **Three Instant View Modes (`Alt+V`):**
  - **Edit** — Pixel-locked tracing & in-canvas reflow overlay directly over your real Google Doc.
  - **Preview** — Clean 100% opaque paper view showing matched words in solid black ink and remaining edits in shaded graphite, synced live as you type.
  - **Off** — Hides the overlay cleanly in one keypress.
- **Smart Navigation & Feedback:**
  - **`Next` (`Alt+N`)** jumps straight to the next unfinished edit and pulses a hairline focus frame around it.
  - **Smart Move Detection (`Moves`)** detects relocated paragraphs so you can cut-and-paste instead of retyping.
  - **Live `%` progress meter** + per-paragraph progress badges (shown only on paragraphs with remaining edits) + quiet `✓` completion pulse.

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
4. Open any Google Doc (`https://docs.google.com/document/d/...`) and click **📄 Blueprint** in the top floating bar to paste your target draft (stored locally per document via `chrome.storage.local`).

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Alt + V` | Cycle **Edit** → **Preview** → **Off** |
| `Alt + N` | Jump to the next unfinished edit |

---

## 🧠 How It Works Under the Hood

Modern Google Docs renders documents onto recycled `<canvas class="kix-canvas-tile-content">` tiles rather than standard DOM text nodes. DocMatica handles this cleanly across two MV3 worlds:

1. **MAIN-World Canvas 2D Hook (`content/canvas-hook.js`):**
   - Intercepts `CanvasRenderingContext2D.prototype.fillText`, `clearRect`, `fillRect`, `drawImage`, and the full Canvas 2D clip stack (`save` / `restore` / `beginPath` / `rect` / `moveTo` / `lineTo` / `clip` + `Path2D`) so Google Docs’ clipped dirty-rect repaints only update the exact changed band.
   - Strips Google Docs’ invisible Unicode bidi control wrappers (`\u202D` / `\u202C`), preserves Retina kerning-adjacent glyph draws, handles cross-page canvas DOM recycling, and publishes measured per-word bounding boxes on a 0ms microtask right after each Kix paint pass.
2. **Zero-Hop Global DP Alignment (`engine/diff-engine.js`):**
   - Segments live canvas lines into paragraphs (supporting both single-spaced blank-line gaps and double-spaced 0.5″ first-line indents) and aligns live canvas word boxes directly to target paragraphs in a single monotonic DP pass with case-sensitive strict matching, edit-span coalescing, and stopword-island absorption.
3. **Shadow-DOM Pixel-Locked Overlay (`content/overlay.js`):**
   - Renders into a `pointer-events: none` Shadow DOM root using atomic `DocumentFragment` swaps synchronized to canvas snapshots, virtually splitting cursor-touched glued tokens (e.g. `cos|In`) so prefix trimming works cleanly even when dragging deletes a trailing space.

---

## 📄 License

[MIT](LICENSE)
