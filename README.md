# 🧱 DocMatica

**A Minecraft Litematica-style schematic overlay for Google Docs.**

DocMatica projects a live, read-only target blueprint directly onto Google Docs’ HTML5 `<canvas>` editor (`canvas.kix-canvas-tile-content`)—so you can click, highlight, delete, and type naturally on your real document while seeing exactly what to delete (red) and what to type next (baseline-locked translucent cyan ghost text).

> **Strictly read-only:** DocMatica never mutates your Google Doc or hijacks your keyboard. Everything runs 100% locally in your browser with zero external network calls.

![DocMatica Live Demo](assets/demo.gif)

---

## ✨ Features

- **Pure Litematica Workflow on Real Google Docs:**
  - **Red strikethrough** marks wrong words, case mismatches, missing spaces, and accidental double spaces—coalesced cleanly into natural phrases.
  - **Sleek cyan `+` ticks** appear only at pure insertion spots (zero visual clutter on red spans).
  - **Delete the red text → translucent blue schematic snaps to your blinking cursor** on the exact same pixel baseline, shrinking character-by-character as you type with **zero flicker**.
- **Three Instant View Modes (`Alt+V`):**
  - **🎯 Live Edit** — Pixel-locked schematic directly over your real Google Doc.
  - **✨ Updated View** — Clean 100% opaque preview showing matched words in solid black and remaining edits in blue, synced live as you type.
  - **👁 Real** — Hides the overlay cleanly in one keypress.
- **Smart Navigation & Feedback:**
  - **`↓ Next` (`Alt+N`)** jumps straight to the next unfinished edit and pulses a focus ring around it.
  - **Smart Move Detection (`✂ Moves`)** detects relocated paragraphs so you can cut-and-paste instead of retyping.
  - **Live `% Built` progress meter** + per-paragraph completion badges (`✓`) + subtle `✓ Placed` confirmation pulse.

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
| `Alt + V` | Cycle **🎯 Live Edit** → **✨ Updated View** → **👁 Real** |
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
