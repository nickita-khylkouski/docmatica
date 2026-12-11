# 🧱 DocMatica

**A Minecraft Litematica-style schematic overlay for Google Docs.**

DocMatica projects a live, read-only target blueprint directly onto Google Docs’ HTML5 `<canvas>` editor (`canvas.kix-canvas-tile-content`)—so you can click, highlight, delete, and type naturally on your real document while seeing exactly what to remove, replace, or insert with seamless in-canvas reflow previews.

> **Strictly read-only:** DocMatica never mutates your Google Doc or hijacks your keyboard. Everything runs 100% locally in your browser with zero external network calls.

![DocMatica Live Demo](assets/demo.gif)

---

## ✨ Features

- **Real In-Canvas Reflow Expansion (Hover & Live Typing):**
  - **Hover over any replace (`›`), insert/suffix (`+`), character diff, or missing-paragraph gap** — or place your blinking cursor to type — and the target text **expands directly inside Google Docs’ canvas**, smoothly pushing following words onto wrapped lines (preserving native Google Docs italics, bold, kerning, and comment highlights via `multiply`-composited Retina canvas blitting with zero glyph clipping) and shifting lower paragraphs and markers in 60fps lockstep.
  - **Click-safe by design:** expansions collapse immediately on `mousedown` or drag-selection so clicks always land on real Google Docs coordinates.
- **Traffic-Light Edit Grammar, Character-Level Diffs & Additive Prefixes:**
  - **Pure deletes** show **red** strikethrough.
  - **Replacements** show **orange** highlight + orange strikethrough + dotted orange underline + orange `›` pip (with a transparent cursor corridor so your blinking caret is never hidden).
  - **Character-level tiny edits** (`realtor's` → `creator's`, `Ringleblum` → `Ringelblum`, `tench` → `trench`) show surgical **green** added letters and **red** deleted letters directly on the word instead of striking through the whole word.
  - **Additive prefixes & suffixes** (`Ullm` → `Ullman,`, `pie` → `piece`, `imagery` → `imagery,`) show only the missing tail in **green** without striking through your typed prefix.
  - **Additions** show **green** `+` ticks for phrases & missing paragraphs (whitespace-aware at both before-space and after-space caret positions), and direct inline **green** `-` / `,` glyphs for missing hyphens and trailing punctuation.
- **Semantic Leniency (`Flex` / `Alt+L`):**
  - Toggle **Flex** in the toolbar to allow natural local synonyms across 240+ academic & everyday groups (e.g. `beneficial` ≈ `better`, `fields` ≈ `dimensions`, `shows` ≈ `demonstrates`, `however` ≈ `yet`) while **strictly preserving punctuation, capitalization, and singular/plural grammar**.
- **Revision-First Reflective Pacing (`Pace` / `Alt+P`):**
  - Slower, calmer revision cadence (5.5–9.5s between clauses/edits, 9.5–13s between sentences, 15–22s paragraph reread checkpoint) with a **clockwise-filling circular countdown ring** both beside your cursor and inside the toolbar `Pace` button (click the ring or press `Alt+Space` anytime to unlock early).
- **Session Activity Logs (`Logs` + `Copy`):**
  - Toggle **Logs** in the toolbar to record timestamped caret positions, typed/deleted text, marker hovers, active diff ops, Pace events, and perf timings, then click **Copy** for a compact agent-ready log.
- **Ultra-Fast Anchor-Split Stream-DP & Canvas-Rendered Marks (`v3.4`):**
  - Anchor-split weighted affine-gap DP (~1–5ms on 1,500+ word essays, 15x–50x faster), incremental canvas snapshots with selection-drag suppression, and per-page Retina `<canvas>` mark rendering (zero 250-node DOM teardown on typing or hover).
- **Hidden by Default on Load + Two View Modes (`Alt+V`):**
  - Starts **hidden/off by default** on Google Docs page load (zero overhead); open anytime from Google Docs’ **Tools → Diagram** menu item right under **Linked objects**, and dismiss anytime with `×`.
  - **Edit** (`Alt+V`) — Pixel-locked tracing & in-canvas reflow overlay directly over your real Google Doc.
  - **Preview** (`Alt+V`) — Clean 100% opaque paper view showing matched words in solid black ink and remaining edits in shaded graphite, synced live as you type.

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
| `Alt + V` | Toggle **Edit** / **Preview** |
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
