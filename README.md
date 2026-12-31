# Basic PDF

A lightweight desktop PDF editor built with Tauri (Rust + the system WebView) — no bundler, no frontend framework, just vanilla JS and native ES modules.

## Features

- Open, edit, save, and close PDF files
- File / Edit / Help menus in the title bar, including **Open Parent Folder** (reveals the file in Explorer) and **Copy File Path**
- Open a PDF by double-clicking it when Basic PDF is the default reader (each launch is its own window)
- Continuous-scroll preview of all pages (fit-to-width or stepped zoom 50–200%)
- Stays responsive on large PDFs: pages and thumbnails are rendered on demand, nearest the view first
- Zoom the preview with the toolbar or Ctrl/Cmd+mouse wheel (around the cursor)
- Select and copy text from pages
- Highlight selected text (Ctrl/Cmd+H) or redact it; both are written on save
- **Markup ribbon** (the Markup button): text, rectangle, ellipse, line and freehand drawing with a color and line-thickness picker, saved into the PDF
- **Fill in forms**: text fields, checkboxes, radio buttons, dropdowns and list boxes in AcroForm PDFs; values are saved and the fields stay editable (XFA forms are not supported)
- **Cryptographic signatures**: optionally sign a placed stamp with a certificate (self-signed, or imported from a `.p12` / `.pfx`); the file shows if it is changed afterwards. Keys are stored encrypted for your Windows account
- **Recognize text on scanned pages** (Edit → Recognize Text (OCR)): image-only pages become selectable and searchable, and the recognized text is saved into the PDF. Runs entirely on your computer (English)
- Find in document (Ctrl/Cmd+F) with match count, next/previous, and on-page highlights
- **Outline view** in the sidebar (switch from Pages): the PDF's bookmarks, or headings detected from text size
- **Collapsible sidebar**: hide it with the Sidebar button or Ctrl/Cmd+B for more reading room; the choice is remembered
- Reorder pages by dragging thumbnails
- Rotate, insert, duplicate, and delete pages
- Insert blank pages (thumbnail context menu) or pages from other PDFs
- Source page rotation is preserved on open, insert, and save
- Draw or upload signatures (PNG, JPEG, or WebP) and place them on any page
- Drag and resize placed signatures (aspect ratio locked)
- Reusable signature library (up to 20 saved signatures; entries can be deleted)
- Light, dark, or system display mode (default follows the OS)
- About dialog from the app name in the title bar
- **Help → Send Feedback**: send a message, screenshots and (optionally) system details and recent errors to the developer. The dialog shows exactly what will be sent, and nothing leaves your computer until you press Send. File names and document contents are never included
- Undo/redo (up to 50 steps)
- Prompt before discarding unsaved changes, including when closing the window
- Keyboard shortcuts for common actions

## Getting started

```bash
npm install
npm start       # launch the app (alias: npm run dev)
```

Requires Rust (stable, MSVC target) and the Visual Studio C++ Build Tools; see `src-tauri/README.md`.

## Building

```bash
npm run build   # NSIS installer → src-tauri/target/release/bundle/nsis/
npm run audit   # npm audit --audit-level=high
```

The build target and the `.pdf` file association are configured in `src-tauri/tauri.conf.json`. Only the Windows NSIS installer is set up. The installed app and Start menu shortcut are named **Basic PDF**.

## Testing

```bash
npm test             # renderer regression suite (Node 26+, no extra dependencies)
npm run test:rust    # signing code in the Rust shell
```

The renderer suite covers the state store, the save pipeline (page assembly, rotation, highlights, redaction fallback, markup, stamps, forms, the signature placeholder), the unsaved-changes flow, and cross-file contracts such as the JS/Rust command list and the version number. See `test/README.md` for what it can and cannot see and how to add tests.

CI runs both suites (`.github/workflows/test.yml`) and a security audit (`.github/workflows/security.yml`) on push and pull request. The audit checks npm packages (`npm audit --audit-level=high`) and the Rust lockfile (`cargo audit`), and it also runs every Monday at 08:00 UTC. It can be started by hand from the Actions tab once that file is on `master`.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl/Cmd+O` | Open |
| `Ctrl/Cmd+S` | Save |
| `Ctrl/Cmd+Shift+S` | Save as |
| `Ctrl/Cmd+Z` | Undo |
| `Ctrl/Cmd+Shift+Z` / `Ctrl/Cmd+Y` | Redo |
| `Ctrl/Cmd+F` | Find in document |
| `Ctrl/Cmd+H` | Highlight the selected text |
| `Ctrl/Cmd+B` | Show / hide the sidebar |
| `[` / `]` | Rotate page left / right |
| `Ctrl/Cmd+A` | Select all text on the current page if a text selection is active; otherwise select all pages |
| `Delete` / `Backspace` | Delete the selected redaction, signature, or pages (ignored while a text selection is active) |
| `ArrowUp` / `ArrowDown` | Previous / next page |
| `PageUp` / `PageDown` | Scroll the preview by about one viewport |
| `Ctrl/Cmd+mouse wheel` | Zoom the preview in / out |
| `Escape` | Close the find bar, then the highlight/redact popover, then other popovers and the About dialog; then leave the active markup tool, cancel signature placement or deselect |

In the find bar, Enter goes to the next match and Shift+Enter to the previous. Matches wrap at the ends.

Right-click a thumbnail for delete, rotate, duplicate, and insert blank page.

Select text on a page to get the Highlight / Redact popover. A redacted page is saved as an image, so the covered text cannot be recovered from the file.

### Signing a document

1. Open the saved-signatures menu (▾ next to **Signature** in the Markup ribbon) and choose **Create self-signed…** or **Import…** (a `.p12` / `.pfx` with its password).
2. When adding a signature, tick **Also apply a cryptographic signature** and pick the identity. Place the stamp; it shows a lock badge.
3. Save. Only one cryptographic signature per document is supported, and no timestamp is added. Self-signed certificates are not trusted by other people's PDF readers: they show the signature as intact but the signer as unverified.

Opening a PDF that already has a digital signature shows a notice: saving rebuilds the file, which removes that signature.

## Architecture

The app is split between a Rust shell and a web renderer:

- **Shell** (`src-tauri/src/lib.rs`, `signing.rs`) owns native OS access — file dialogs, filesystem I/O, context menus, persistent settings (a JSON file in the app config folder), display theme, app info for the About dialog, revealing a file in Explorer, native confirmation prompts, and the PDF path the OS passes when the app is launched as the default reader. It prompts on window close if the renderer has unsaved changes. It also holds the signing identities (private keys protected with Windows DPAPI) and produces the CMS/CAdES signature. Multiple instances are allowed.
- **Bridge** (`src-tauri/src/bridge.js`) is injected before any page script and exposes those commands as `window.nativeAPI`, the renderer's only route to the OS. It also draws the window's minimize / maximize / close buttons.
- **Renderer** (`src/`) uses two PDF libraries with distinct roles:
  - [pdf.js](https://mozilla.github.io/pdf.js/) renders pages to `<canvas>` for on-screen display and builds a text layer for select, copy, and find.
  - [pdf-lib](https://pdf-lib.js.org/) assembles the final output document at save time — copying pages, applying rotations, writing form values, drawing highlights and markup, flattening redacted pages to images, embedding signature stamps, and reserving the placeholder the shell fills with the cryptographic signature.
  - [tesseract.js](https://github.com/naptha/tesseract.js) recognizes text on scanned pages (Edit → Recognize Text), offline in a web worker with a bundled English model.

State lives in a single store (`src/state.js`) mutated only through `dispatch(action)`, with a single `render()` function in `src/main.js` reacting to changes.

The renderer has no bundler. Before each run or build, `src-tauri/scripts/assemble-frontend.mjs` copies it, with only the pdf.js, pdf-lib and tesseract.js files it needs, into the folder Tauri serves.

See `CLAUDE.md` for a full module-by-module breakdown and `src-tauri/README.md` for the shell. `features/features.md` is the functional specification; text-layer, find, and highlight/redaction details are in `features/feature-select-text.md`, `features/feature-search-text.md`, and `features/feature-annotate.md`. OCR is in `features/feature-ocr.md`. Forms and cryptographic signatures have their own notes: `features/feature-forms-plan.md` and `features/feature-digital-signature-guide.md` (each starts with an "As built" section).

## License

MIT © 2026 barrven
