# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Branch workflow

All new work (features, fixes, docs, tests) goes on the `dev` branch. Never commit to `master` directly, and never create other long-lived branches. Merge `dev` into `master` only when the user explicitly says to. If `dev` does not exist, create it from `master`; if you are on `master`, switch to `dev` before editing.

## Commands

```bash
npm start          # launch the app with `tauri dev` (alias: npm run dev)
npm run build      # `tauri build`: NSIS installer → src-tauri/target/release/bundle/nsis/
npm run audit      # npm audit --audit-level=high
```

Building needs Rust (stable, `x86_64-pc-windows-msvc`) and the Visual Studio C++ Build Tools with a Windows SDK. The Tauri CLI is a dev dependency. See `src-tauri/README.md`.

There is no linter configured. Tests:

```bash
npm test             # renderer regression suite in test/ (node:test, Node 26+)
npm run test:rust    # signing code: cargo test --lib in src-tauri
```

`.github/workflows/test.yml` runs both on push and pull request. `.github/workflows/security.yml` runs `npm audit --audit-level=high` and `cargo audit` (via `rustsec/audit-check`) on push, pull request, `workflow_dispatch`, and weekly (Monday 08:00 UTC). See the Tests section below and `test/README.md`.

### App name and version

The visible name is **Basic PDF** (`productName` in `package.json` and `src-tauri/tauri.conf.json`). That is what the window, installer, and Start menu shortcut use.

`package.json` `"name"` must stay a valid npm package id (`basic-pdf`: lowercase, no spaces). Do not change `"name"` to the display name.

The version (currently 4.0.0) is repeated in four places that must be bumped together: `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, and the fallback in `src/about.js`. The About dialog shows the version the shell reports (`get_app_info`, from `tauri.conf.json`); the `src/about.js` value is used only if that call fails. The installer file name carries it too (`Basic PDF_4.0.0_x64-setup.exe`).

## Architecture

This is a Tauri desktop app (Rust shell, system WebView2) with a vanilla-JS renderer: no bundler and no frontend framework. All browser-side code uses native ES modules that import pdf.js and pdf-lib from `../node_modules/` paths.

### Shell boundary

**Shell** (`src-tauri/src/lib.rs`) owns all native OS access: file open/save dialogs, filesystem reads/writes, right-click context menus, persistent settings, OS-level "open this PDF", display theme, About-dialog app info, the frameless window's minimize / maximize / close / drag commands, and the unsaved-changes prompt when closing the window. It exposes Tauri commands (`pick_open_file`, `pick_save_path`, `read_file_bytes`, `save_file`, `show_context_menu`, `store_get`, `store_set`, `set_dirty`, `get_theme`, `set_theme`, `get_app_info`, `send_feedback`, `take_pending_open_path`, `reveal_in_folder`, `open_url`, `prompt_unsaved`, `confirm_action`, the signing commands `list_identities` / `import_identity` / `generate_self_signed_identity` / `remove_identity` / `sign_pdf` (in `src-tauri/src/signing.rs`), `verify_signatures` (in `src-tauri/src/verify.rs`), and five `window_*` commands) and emits a `theme-updated` event to the renderer. PDF bytes cross the boundary as raw binary, not JSON: `read_file_bytes` returns a raw response, and `save_file` takes a raw body with the destination path in the `x-path` header. Theme preference is `'system'` (default, follows the OS), `'light'`, `'dark'`, or one of the named palettes `'nordic'`, `'synthwave'` (dark window chrome) and `'sage'`, `'classic'` (light window chrome); the list is `THEMES` in `lib.rs` and must match `PREFERENCES` in `src/theme.js` (a contract test checks it), and each palette is an `html[data-theme="…"]` block of CSS variables in `src/style.css`. Settings are a JSON file, `basic-pdf.json`, in the app config folder (`%APPDATA%/com.barrven.basic-pdf`). Open / Save As dialogs use `lastDir` from that file (the folder of the last file the app opened or saved); if that folder is gone, the dialog uses the OS default.

Windows Default Apps launches a new process with the PDF as an argument. The shell keeps that path until the renderer registers `onOpenPath`, which pulls it with `take_pending_open_path`. There is no single-instance lock — each launch gets its own window.

Hardening: the renderer has no Node or filesystem access, only the commands above; the capability file (`src-tauri/capabilities/default.json`) grants only `core:event:default`; `on_navigation` keeps the window on the app's own origin (`tauri.localhost`, plus the dev server's address under `tauri dev`). `index.html` ships a strict CSP (`default-src 'none'`, `script-src 'self' 'wasm-unsafe-eval'` for pdf.js WASM, `worker-src 'self' blob:` for the pdf.js worker). The renderer's only network access is Google Fonts (`fonts.googleapis.com` / `fonts.gstatic.com`), which `index.html` loads for DM Sans and DM Mono; without a connection the UI falls back to system fonts. The one other thing that leaves the machine is feedback the user chooses to send (Help → Send Feedback): the renderer builds the form, and the Rust shell (`src-tauri/src/feedback.rs`) posts it to `https://barrven.com/api/feedback` with the app's key in `X-Feedback-Key`, so the CSP stays `connect-src 'self'` and the key is never in JavaScript. The key is read at build time from `BASIC_PDF_FEEDBACK_KEY` (`option_env!`); a build without it can't send feedback. Never commit the key. It can be extracted from the installed program, so it only identifies the app and is revoked on the server if it leaks.

**Bridge** (`src-tauri/src/bridge.js`) is injected as an initialization script before any page script. It defines `window.nativeAPI` (`openFile`, `openFileBytes`, `saveFile`, `saveFileAs`, `showContextMenu`, `getStoreValue`, `setStoreValue`, `setDirty`, `getAppInfo`, `getTheme`, `setTheme`, `onThemeUpdated`, `onOpenPath`, `revealInFolder`, `openExternal`, `closeWindow`, `promptUnsaved`, `confirm`, `listIdentities`, `importIdentity`, `generateSelfSignedIdentity`, `removeIdentity`, `signPdf`, `verifySignatures`) on top of Tauri's `invoke`, which is the renderer's only route to the OS. It also builds the caption buttons inside `#window-controls-spacer` and handles title-bar drag and double-click-to-maximize, because the window is frameless.

**Frontend assembly** (`src-tauri/scripts/assemble-frontend.mjs`) runs before `tauri dev` and `tauri build`. It copies `index.html`, `icon.png`, `src/`, and only the needed pdf.js / pdf-lib / tesseract.js files (the OCR worker, the SIMD LSTM WASM core and the English model) into `src-tauri/frontend-dist/` (git-ignored), rewrites `../node_modules/` to `../vendor/` in the copied JS, and widens the copied CSP's `connect-src` for Tauri IPC. The sources are never modified. `tauri dev` serves that folder from a local dev server (normally `http://127.0.0.1:1430`), and a built app serves it from `tauri.localhost`. Edits to `src/` or `index.html` only reach the app after `npm start` is re-run; edits under `src-tauri/` rebuild and relaunch automatically while `npm start` is running. If the renderer imports a new library file, add it to `COPIES` in that script.

### Renderer architecture

`src/main.js` is the entry point. It boots all modules and subscribes a single `render()` function to the state store. The render function diffs the previous and current state to decide which sub-renders to call — it is the only place that drives UI updates.

- `pages` / `filePath` changes rebuild thumbnails and re-run an open find query (`onSearchDocumentChanged()`). Find also re-runs when the redaction set changes.
- `pages` / `zoom` / `filePath` changes rebuild the preview stack (`renderPreview()`).
- `focusedPage` alone scrolls the existing stack (`scrollPreviewToFocused()`); it does not re-rasterize canvases.
- `signatures` / `selectedSig` changes only refresh stamp overlay DOM.
- `annotations` / `selectedAnnotation` changes only refresh highlight/redact overlay DOM.
- `ocrText` changes rebuild only the affected pages' text layers (`refreshPageTextLayers()`) and re-run an open find.
- Text edits (`textedit` annotations) that change rebuild those pages' text layers (`refreshTextLayersAt()`) and re-run an open find.

**State** (`src/state.js`) is a single `appState` object mutated only through `dispatch(action)`. Subscribers are notified after every dispatch. Undo/redo snapshots only `pages`, `signatures`, `annotations`, and `fieldValues` (not zoom, selection, loading, etc.), capped at 50 entries. `loading` is set while a PDF is opened or inserted; a workspace overlay spinner stays up until the preview stack has been laid out. The sidebar's width, collapsed state and view are UI state kept in `localStorage` (`sidebarWidth`, `sidebarCollapsed`, `sidebarView`) rather than in the shell's settings file.

**Two-library PDF model**: The app uses two separate PDF libraries with distinct roles:
- **pdf.js** (`src/renderer.js`) — renders pages to `<canvas>` for display, extracts `getTextContent()` (cached by `sourceId` + `originalIndex`), and supplies the viewport used by the text layer. Each loaded file is keyed by a `sourceId` in a module-level `Map`. `getPageTextContent()` returns a page's OCR result (`appState.ocrText`) when it has one; `getNativeTextContent()` always returns the PDF's own text. Documents are opened with `cMapUrl` and `standardFontDataUrl` (`useWorkerFetch: false`, so they are fetched on the main thread).
- **pdf-lib** (`src/pdf-engine.js`) — assembles the output document at save time. `buildOutputDoc()` copies pages from every source (by `sourceId`) into a fresh `PDFDocument`, applies rotations (always, including 0), draws highlight rectangles (`BlendMode.Multiply`), embeds signature images, and flattens pages that have redactions to a PNG so the covered text is not extractable.

**OCR** (`src/ocr.js`, `features/feature-ocr.md`): Edit → Recognize Text runs Tesseract (tesseract.js, bundled English model, in a web worker, offline) on every non-blank source page with no text of its own. Each recognized line becomes a pdf.js-shaped text item in the page's PDF user space, stored per source page in `appState.ocrText` (`${sourceId}:${originalIndex}` → `{ items, styles }`) by `SET_OCR_TEXT`, which marks the document edited but is not in undo history. The text layer, find and annotations read it through `getPageTextContent()`. On save, `addOcrTextToPage()` writes it as invisible Helvetica text; on a redaction-flattened page it is put back with the page's other visible text. Opening a file whose first pages have no text shows a notice pointing at the menu item.

**Text editing** (`src/text-edit.js`, `src/text-edit-ui.js`, `src/content-edit.js`, `src/text-edit-save.js`, `features/feature-edit-text.md`): the ribbon's Edit text tool turns a clicked line of the text layer (OCR text included) into a `textedit` annotation with the new text, a standard-14 font, size, sampled colours and a baseline `frame` in the source page's PDF user space (not visual space, so rotation leaves it alone). `applyTextEdits()` gives the text layer, find and flattened pages the edited text. On save, `removeTextUnderBoxes()` takes the original glyphs out of the copied page's content stream (a small content-stream interpreter rewrites the show operators as TJ arrays with the removed glyphs as offsets), a background-coloured box is drawn only where no glyph could be removed, and the new text is drawn with the line's text matrix.

**Pages model**: `appState.pages` is an array of `{ id, sourceId, originalIndex, rotation, width, height }` entries created via `createPageEntry()`. `width` / `height` are the page's unrotated size in pt (pdf.js viewport at rotation 0, from `unrotatedPageSize()`; A4 for blank pages). `id` is a UUID used to remap signatures, selection, and focus when pages are reordered, inserted, duplicated, or deleted. Inserting a PDF creates a new `sourceId`; the primary file always uses `PRIMARY_SOURCE_ID = 'primary'`. A blank page is represented by `originalIndex === -1`. `rotation` is the absolute display/save angle (0/90/180/270), seeded from the source page's `/Rotate` on open or insert — not an additive delta. When `SET_PAGE_ORDER` or `SET_ROTATION` changes a page's rotation, the reducer turns that page's stamps, highlights, redactions and markup into the new visual space (boxes swap width/height; stamps and text boxes keep their size and move with their centre), so they stay on the same content. Entries without a size are left alone.

**Reordering** (`src/page-order.js`, `src/organizer.js`): `movePagesTo(pages, indices, gap)` moves a set of pages, kept in document order, into a gap of the current list; `movePagesBy` steps them one place past the nearest unselected page; `applyPageMove()` dispatches one `SET_PAGE_ORDER` and selects the moved pages. A thumbnail drag carries the whole selection when it starts on a selected page (`dragPagesFor`), otherwise just that page. The Organize view (`#organizer`, over the workspace) is a lazily rendered grid of the same pages and selection; `main.js` rebuilds it on page changes while it is open, and it keeps tile canvases by page id across reorders. The Move Pages dialog (`#move-pages-modal-backdrop`) moves the selection before / after a page number.

The toolbar "Add page" button is commented out; blank pages are still available from the thumbnail context menu (`Insert blank page after`).

**Password-protected and signed files** (`features/feature-encrypted-signed.md`): `loadFromBytes()` runs `openProtected()` first, which decrypts a protected file in `src/pdf-crypto.js` (asking for the password through `askPassword()` in `src/security-ui.js`). `appState.fileBytes` is then the decrypted document that pdf.js and pdf-lib read, `appState.originalBytes` the file as opened, and `appState.security` holds the file key and the original `/Encrypt` so saves are encrypted again. `appState.permissions` (null when nothing is restricted) comes from the security settings and any DocMDP certification level; `dispatch()` refuses edits whose `permissionFor(action)` is not allowed and calls the handler set with `setPermissionDeniedHandler`. Existing signatures are read into `appState.docSignatures` and checked by the shell (`verifySignatures`, results in `SET_SIGNATURE_CHECKS`). While a document has signatures, a save whose only edits are form values and at most one digital signature goes through `buildIncrementalBytes()` (`src/pdf-incremental.js`), which appends to `originalBytes` instead of rebuilding, so the old signatures stay valid; any other save asks first and clears the old signature values.

**Signatures** are stored as `{ id, pageIndex, x, y, width, height, opacity, dataUrl }` in `appState.signatures`, plus `digital: true, identityId, signerLabel` when the stamp should also carry a cryptographic signature (at most one per document; `buildOutputBytes()` in `src/pdf-engine.js` reserves the placeholder and calls `signPdf` last). Coordinates are in pdf.js visual top-left space for the page at its current rotation. `buildOutputDoc()` converts those into pdf-lib's unrotated media-box space (and rotates the image) when embedding. `SET_PAGE_ORDER` / `INSERT_PAGES` remap `pageIndex` by page `id` so stamps follow the page they were placed on. Placed stamps can be dragged and resized with eight handles (aspect ratio locked, min 20pt). `opacity` is always 1: preview and save honor the field, but there is no control that changes it. The saved library (persisted in the shell's settings file) is capped at 20 entries in `src/store.js`; entries can be removed from the library popover. WebP uploads are rasterized to PNG before save.

**Annotations** (`appState.annotations`) are `{ id, type, pageIndex, rects, color }` with `type` `'highlight'` or `'redact'`. Text edits use the same array with `type` `'textedit'` (see Text editing above). Drawn markup (`src/markup.js`) uses the same array with `type` `'text' | 'rect' | 'ellipse' | 'line' | 'draw'` and its own geometry fields (`x/y/width/height`, `x1..y2`, `points`, `text`, `color`, `strokeWidth`) instead of `rects`; never assume `rects` exists. Rects use the same visual top-left space as stamps. The selection popover `#annotate-popover` (`src/annotate.js`) is no longer shown on text selection; use `Ctrl/Cmd+H` or the Highlight / Redact ribbon buttons. Right-clicking selected text offers a native "Copy"-only menu (`src/shortcuts.js`). Highlights sit under the text layer; redactions sit above it and block select/copy. On save, highlights are multiply-blend rectangles; a page with any redaction is rasterized (if that fails, the page is copied with black boxes drawn over it and the save ends with an error modal naming the page, because its text is still extractable) (isolated pdf.js document at 2×, long edge capped at 3000px) so the covered glyphs are not in the output. The text that is not under a box is put back as invisible text (render mode 3, Helvetica, positioned from pdf.js `getTextContent()`, items trimmed per character around the boxes), so the rest of the page stays searchable and selectable after reopening. `SET_PAGE_ORDER` / `INSERT_PAGES` remap annotation `pageIndex` by page `id`.

### Preview

The preview pane (`#preview-pane`) is a continuous vertical stack of `.preview-page` nodes (canvas + highlight overlay + pdf.js `TextLayer` + redaction overlay + signature overlay), not a single-page canvas. Stack order is canvas, then `.text-edit-layer` (edited lines), then `.annot-highlight-layer`, then `.textLayer`, then `.annot-redact-layer`, then `.annot-form-layer` (fillable form widgets, push buttons, and clickable Link annotations, which are scanned on every non-blank page, form or not), then `.markup-layer` (drawn markup SVG), then `.signature-overlay-layer`. Pages are measured, laid out, then rasterized lazily with `IntersectionObserver` (`src/preview.js`). A page canvas gets its backing store only when it is rasterized, and pages far from the viewport are freed again (canvas and text layer; at most 12 rendered pages are kept outside the observer margin) and re-render when scrolled back to. Fit-to-width (`zoom === null`) scales each page to the pane width; numeric zoom uses a shared `%` scale from `src/zoom.js` (steps 50–200). Scrolling updates `focusedPage` (and single-page selection) from whichever page sits near the top of the viewport. Thumbnail clicks and arrow keys scroll that page into view.

The text layer is built only for visible (or near-viewport) non-blank pages after the canvas paints, using the cached `getTextContent()` payload. It enables drag-select, copy, and find highlights. Pointer events on `.textLayer` are disabled during signature placement. Click-after-drag does not deselect a stamp. `Ctrl/Cmd+A` selects all text in the active layer when a text selection is already there; otherwise it selects all pages. Cross-page selection is not supported.

`Ctrl/Cmd+mouse wheel` over the preview steps zoom in/out using the same list as the toolbar buttons. After the stack rebuilds, a scroll anchor keeps the point under the cursor in place. Wheel zoom is ignored during signature placement and while a modal is open. Ctrl/Cmd+wheel is `preventDefault`ed in `src/shortcuts.js`, so the shortcut never scales the whole UI.

**Render queue**: all page rasterization (preview and thumbnails) goes through `scheduleRender()` in `src/renderer.js`. Preview pages run before thumbnails, nearest to `focusedPage` first, two at a time, and a request whose page has scrolled away before its turn is dropped. Thumbnails (`src/sidebar.js`) are rendered only when they scroll near the sidebar viewport; until then each is a blank placeholder with a typical page shape.

### Find

`src/search.js` implements case-insensitive substring search over the composed `appState.pages` list (not the original file’s page numbers). `Ctrl/Cmd+F` opens `#find-bar` above the preview; Escape closes it first (before placement-cancel / deselect). Enter / Shift+Enter and the ↑/↓ buttons move next/prev and wrap. Extraction is incremental and debounced (200ms); status shows `3 of …` until every page has been walked, then `3 of 12` or `No matches`. Blank pages are skipped. Hits are remapped by re-running the query when `pages` / `filePath` change, and when the redaction set changes. Hits that overlap a redaction are omitted. Highlights (`find-match` / `find-match-current`) are applied only on pages that already have a text layer; jumping to an off-screen hit waits for lazy paint. This is a find-session overlay — it is not written to the PDF on save.

### Dirty state

The renderer must not use `window.confirm`: `tauri-plugin-dialog` replaces it with an async version that returns a Promise (always truthy) and needs a capability this app does not grant. Use `nativeAPI.promptUnsaved` (Save / Don't save / Cancel) or `nativeAPI.confirm` instead.

`dirty` is set on page/signature/annotation/form edits, and each edit bumps `appState.editRevision`. A save clears `dirty` only if `editRevision` is unchanged since it started building the bytes, so an edit made during the write still prompts on close. Opening another file or closing the current file prompts through `resolveUnsavedChanges()` in `src/pdf-engine.js` (`nativeAPI.promptUnsaved`: save, discard or cancel; a cancelled or failed save keeps the file open). Closing the window prompts in the shell: the renderer calls `setDirty` on every dirty change, and the `CloseRequested` window event shows a native dialog when the dirty flag is set.

### Module responsibilities

| File | Role |
|------|------|
| `src/state.js` | Central store, dispatch, pub/sub, undo/redo, page ids, signature/annotation remapping |
| `src/main.js` | Boot, render loop, toast, error modal, document-loading overlay, dirty sync to the shell, OS file-open hookup |
| `src/renderer.js` | pdf.js wrapper — load/clear sources, page fetch, text-content cache, CMap/standard-font URLs, blank-page helper, isolated docs for redaction flatten, the shared render queue (`scheduleRender`) |
| `src/pdf-engine.js` | pdf-lib wrapper — open, save, saveAs, close, OS `openPath`, `buildOutputDoc` (highlights, redaction flatten, stamps) |
| `src/menubar.js` | Title-bar File / Edit / Help dropdown menus (open, save, undo/redo, find, Recognize Text (OCR), page ops, About) |
| `src/toolbar.js` | Toolbar (Markup toggle, page counter, zoom), expandable markup ribbon (Edit text, markup tools + Signature), insert/delete/rotate helpers |
| `src/markup.js` | Markup tools from the ribbon: text, rectangle, ellipse, line, freehand. Highlight / Redact buttons leave any drawing tool and arm text-selection mode (applies to the next selection; Esc or a second click cancels). Pointer drawing, text editor, SVG `.markup-layer` per page, click-to-select |
| `src/text-edit.js` | Text edit model: line picking, user-space frames and boxes, `applyTextEdits()`, standard-font choice and metrics, colour sampling |
| `src/text-edit-ui.js` | Edit text tool: click-to-edit input over the line, `.text-edit-layer` preview |
| `src/content-edit.js` | Content-stream tokenizer and text-state interpreter; removes glyphs inside boxes from a pdf-lib page (`removeTextUnderBoxes()`) |
| `src/text-edit-save.js` | Writes edits on save: glyph removal, cover fallback, new text; and onto redaction-flattened canvases |
| `src/markup-save.js` | Draws markup annotations into the saved PDF (pdf-lib, rotation-aware) and onto redaction-flattened pages (canvas) |
| `src/forms.js` | Fillable AcroForm widgets (text, checkbox, radio, dropdown, list): detection, DOM controls, edits into `appState.fieldValues`, values for redaction-flattened pages |
| `src/form-actions.js` | Push-button actions (GoTo, Named, URI after a confirm, ResetForm) and `AFSimple_Calculate` recalculation. No PDF JavaScript engine: scripts are never run. Hide/Show buttons toggle field visibility for display only (not saved); Submit buttons are unsupported and show a toast |
| `src/form-format.js` | Acrobat field formats and validation read as data (`AFDate_*`, `AFTime_*`, `AFNumber_*`, `AFPercent_*`, `AFSpecial_*`, `AFRange_Validate`): lenient date/number parsing, reformat on commit, range checks, keystroke filter. Pure, no DOM |
| `src/form-hide.js` | Reads Hide/Show and SubmitForm button actions from the file with pdf-lib, because pdf.js drops them; `readButtonActions()` and `rectKey()`. Structure only, nothing is executed |
| `src/forms-save.js` | pdf-lib side of forms: write values into the source doc, strip widget `/P`, rebuild `/AcroForm` |
| `src/pdf-signature.js` | `/Sig` placeholder + signature field for the shell to fill (optionally with the stamp as its appearance); reads existing signatures and DocMDP; clears them for a rebuild |
| `src/pdf-crypto.js` | Standard security handler: password check (R2–R6), decrypt on open, re-encrypt on save, `/P` permissions. MD5/RC4 here, SHA-2/AES from WebCrypto |
| `src/pdf-incremental.js` | Incremental updates: fingerprints objects, appends only new or changed ones with a classic xref table or xref stream and `/Prev` |
| `src/security-ui.js` | Password prompt, the banner for protected or signed files, the Signatures and Security panel, copy blocking |
| `src/security-text.js` | Wording for the banner, panel, permission toasts and the remove-signatures prompt (no DOM) |
| `src/identities.js` | Signing identities UI (list, create self-signed, import PFX) and the per-stamp "also sign cryptographically" choice |
| `src/ocr.js` | OCR of image-only pages: page choice, rendering, the tesseract.js worker (loaded on first use), Tesseract lines → pdf.js text items, progress/cancel, the "looks like a scan" notice |
| `src/zoom.js` | Shared zoom step list (50–200%) and `snapZoom()` used by toolbar and wheel zoom |
| `src/outline.js` | Sidebar Pages / Outline switch. Outline uses the PDF's bookmarks, else headings detected from text size; click jumps to the page, current section follows scrolling |
| `src/page-order.js` | Moving several pages: pure `movePagesTo` / `movePagesBy` / `gapForPage`, `applyPageMove()` (one undoable `SET_PAGE_ORDER`, moved pages selected), shared click-selection and drag-set helpers |
| `src/organizer.js` | Organize view (page grid with drag-and-drop and move / rotate / delete buttons) and the Move Pages dialog |
| `src/sidebar.js` | Thumbnail list (rendered lazily through the render queue), drag-to-reorder, click selection, context menu, resizable width, collapse / expand (`toggleSidebar()`; thumbnails built while collapsed are rebuilt on expand, and `sidebar-resized` makes the preview re-fit) |
| `src/preview.js` | Continuous-scroll page stack, lazy canvas + text-layer render and freeing of distant pages, signature/annotation overlays, Ctrl/Cmd+wheel zoom, find highlights |
| `src/search.js` | Find bar, incremental walker over composed pages, next/prev, highlight coordination |
| `src/annotate.js` | Selection popover, highlight/redact create/remove, selection→rect conversion, find/redaction overlap |
| `src/signature.js` | Signature modal (draw/upload), placement mode, library popover (including delete) |
| `src/store.js` | Signature library persistence (through `window.nativeAPI` store calls) |
| `src/theme.js` | Theme (system / light / dark, plus the Nordic, Synthwave, Sage and Classic palettes), title-bar popover, `data-theme` on `<html>` |
| `src/feedback.js` | Help → Send Feedback dialog: form, screenshots, the "what will be sent" preview, an in-memory scrubbed log of uncaught errors, and the multipart body handed to `nativeAPI.sendFeedback`. Sends counts and open panels only, never file names or document text |
| `src/about.js` | About modal, opened from Help → About (`nativeAPI.getAppInfo()`) |
| `src/shortcuts-help.js` | Keyboard shortcuts modal, opened from Help → Keyboard Shortcuts; the list is a hand-maintained table, update it when `src/shortcuts.js` changes |
| `src/shortcuts.js` | Global keyboard shortcuts |
| `src-tauri/src/lib.rs` | Rust shell: Tauri commands, settings file, context menu, theme, frameless-window commands, close prompt |
| `src-tauri/src/feedback.rs` | Posts the feedback form to barrven.com (ureq + the system TLS stack), adds the build-time app key, maps replies to messages; unit tests (`cargo test --lib`) |
| `src-tauri/src/signing.rs` | Identities (DPAPI-protected), CMS/CAdES signing, `/ByteRange` + `/Contents` patching, unit tests (`cargo test --lib`) |
| `src-tauri/src/verify.rs` | Checks existing signatures: CMS parse, byte-range digest, RSA / ECDSA P-256 / P-384 verification, Windows chain trust; unit tests |
| `src-tauri/src/bridge.js` | `window.nativeAPI` on top of Tauri `invoke`; caption buttons and title-bar drag |
| `src-tauri/scripts/assemble-frontend.mjs` | Builds `src-tauri/frontend-dist/` before `tauri dev` / `tauri build` |

### Keyboard shortcuts (implemented in `src/shortcuts.js`; Ctrl/Cmd+wheel zoom is in `src/preview.js`)

`Ctrl/Cmd+O` open, `Ctrl/Cmd+S` save, `Ctrl/Cmd+Shift+S` save as, `Ctrl/Cmd+W` close the open file (`closeFile()`, with the unsaved-changes prompt), or close the window when no file is open (`nativeAPI.closeWindow`, which goes through the shell's close prompt), `Ctrl/Cmd+I` insert PDF (`insertPdfFile()`), `Ctrl/Cmd+Shift+O` open / close the Organize view, `Ctrl/Cmd+B` show / hide the sidebar (ignored while the Organize view is open), `Ctrl/Cmd+M` Move Pages dialog, `Alt+ArrowUp` / `Alt+ArrowDown` (Left / Right too) move the selected pages one place, `Alt+Home` / `Alt+End` to the start / end, `Ctrl/Cmd+P` print (document only: `printDocument()` in `src/pdf-engine.js` renders the output pages into a print-only `#print-root`; `@media print` in `style.css` hides the UI), `Ctrl/Cmd+Z` undo, `Ctrl/Cmd+Shift+Z` / `Ctrl/Cmd+Y` redo, `Ctrl/Cmd+F` find, `Ctrl/Cmd+H` highlight current text selection, `[` rotate left, `]` rotate right, `Ctrl/Cmd+A` select all text in the active layer if a text selection is active else select all pages, `Delete/Backspace` delete selected redaction, signature, or pages (skipped while a non-collapsed text selection is active), `ArrowUp` / `ArrowDown` previous/next page (also `ArrowLeft` / `ArrowRight` while the Organize view is open), `PageUp` / `PageDown` scroll the preview by about one viewport, `Ctrl/Cmd+mouse wheel` zoom the preview in / out, `Escape` close find bar, then the annotate popover (and collapse the selection), then theme/about popovers, the About modal and the Move Pages dialog, then cancel placement / deselect, then close the Organize view.

### Related feature notes

All of these live in `features/`.

As-built notes (these features are implemented):

- `features/features.md` — functional specification of what the app does
- `features/feature-select-text.md` — pdf.js text layer, select-and-copy, interaction with stamps and `Ctrl+A`
- `features/feature-search-text.md` — Ctrl/Cmd+F find bar on that same text layer and extract cache
- `features/feature-annotate.md` — saved highlight and redaction on that same text layer
- `features/feature-forms-plan.md` — AcroForm field filling (implemented; "As built" section first, original plan after)
- `features/feature-edit-text.md` — editing existing text: line picking, model, preview, glyph removal on save, what is not done yet
- `features/feature-ocr.md` — OCR of scanned pages with bundled Tesseract: engine files, coordinate mapping, save
- `features/feature-digital-signature-guide.md` — cryptographic (CAdES) signatures signed in the Rust shell (implemented; "As built" section first, original guide after)
- `features/feature-encrypted-signed.md` — password-protected PDFs, permissions, checking existing signatures, incremental saves (first increment; what is missing is listed at the end)

Planning notes (not implemented):

- `features/v3-plan.md` — recommendation for the v3 stack: keep Tauri and the JS UI, cross-platform gaps, and PDFium/qpdf as the next PDF core

`todos.md` tracks the backlog; everything listed there is currently done.

### Tests

`test/` holds the renderer regression suite (`npm test`); `test/fixtures/` holds protected PDFs made by qpdf (user password `user`, owner password `owner`; `restricted.pdf` has only an owner password) and `two-signers.pdf` (signed by pyHanko, RSA then P-384), used by the JS and Rust tests; `test/form.pdf` and `test/link-test.pdf` are sample files for checking forms and links by hand in `npm start`. It uses Node's built-in runner and stubs the browser-only modules (`main.js`, `renderer.js`, `preview.js`, `signature.js`, pdf.js) via `mock.module`, so state, the save pipeline and the pure helpers run unmodified. Add a test whenever behaviour changes; when fixing a bug, add the failing test first.

| File | Covers |
|------|--------|
| `test/state.test.mjs` | Every reducer action, page-identity remapping, undo/redo, dirty flag |
| `test/page-order.test.mjs` | Moving several pages (to a gap, one step, start / end, before / after a page number), selection after a move, undo, stamps following pages, refused moves, drag sets |
| `test/sidebar.test.mjs` | Collapsing and expanding the sidebar: hidden elements, toolbar button state, saved choice, preview re-fit event |
| `test/units.test.mjs` | Zoom, find hits, rect merging/overlap, find-vs-redaction, markup coordinate mapping, signature library |
| `test/engine.test.mjs` | `saveDocument` / `closeFile` / `loadFromBytes` end to end: page assembly, rotation, highlights, redaction fallback, markup, stamps, forms, signature placeholder, unsaved prompts |
| `test/form-actions.test.mjs` | Push-button actions, form calculation parsing, reset and Hide handling |
| `test/form-format.test.mjs` | Field format/validation parsing, date/time/number/percent/special commit, masks, ranges, display of raw PDF values |
| `test/form-hide.test.mjs` | Reading Hide/Show and Submit actions from PDF button widgets |
| `test/security.test.mjs` | Decrypting the qpdf fixtures in `test/fixtures/` (RC4, AES-128, AES-256 R5/R6, owner-only), re-encryption on save, permissions, reading signatures, incremental saves (plain, xref-table, protected) |
| `test/ocr.test.mjs` | OCR line → text item mapping (upright and rotated), page choice, `SET_OCR_TEXT`, invisible text on save |
| `test/text-edit.test.mjs` | Content-stream parsing and glyph removal, font widths, line picking, edits applied to text, font/colour choice, `UPDATE_ANNOTATION`, saved edits read back with pdf.js |
| `test/feedback.test.mjs` | Error scrubbing and log, session/environment description (no file names), payload and multipart body, validation |
| `test/contracts.test.mjs` | JS/Rust/HTML/build-script consistency: version in four places, `nativeAPI` vs bridge vs Rust commands, signing placeholder, `COPIES`, element ids, CSP, theme names in JS, Rust and CSS |
| `test/theme.test.mjs` | Theme preference list, fallback, and which `data-theme` each preference resolves to |
| `test/helpers/` | `mocks.mjs` (module stubs, `fake.pdfjs`, `installNativeAPI`), `pdf.mjs` (PDF fixtures and inspection) |

Not covered (check by hand in `npm start`): preview rendering and overlays, drag/resize, redaction flattening to an image, native dialogs, real signing over IPC, the password prompt and Signatures panel, the Windows certificate-trust check. A new source module that the tested code imports and that touches `document` at import time needs a stub in `installMocks()`; a new native command must be added to `bridge.js` and `lib.rs` together (the contract test fails otherwise).

### Build output

Tauri config is in `src-tauri/tauri.conf.json` (product name, identifier, icons, NSIS target, and a `.pdf` `fileAssociations` entry). Only the Windows NSIS installer is configured; macOS and Linux bundles are not set up. The installer lands in `src-tauri/target/release/bundle/nsis/`. `src-tauri/target/` and `src-tauri/frontend-dist/` are build output and git-ignored.
