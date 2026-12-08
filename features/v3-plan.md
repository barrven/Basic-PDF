# v3 plan: stack for speed, capability, and cross-platform

**Status:** recommendation. Not scheduled. Written from the v3.1.2 architecture (Tauri 2, vanilla JS, pdf.js 4.10.38, pdf-lib 1.17.1).

Keep Tauri and the JavaScript UI. A different app shell would not make Basic PDF faster or more capable. The ceiling is pdf.js for display and pdf-lib for saving.

## What is already the right stack

Tauri 2 plus the system web view is the efficient cross-platform shell. The window, file access, and signing already live in Rust. The page UI (text selection, find, forms, markup) is ordinary DOM, which is the right tool for that work.

Electron would ship a second Chromium and use more memory for the same PDF limits. Qt, Flutter, or a native Rust UI would mean rewriting the text layer, form widgets, and markup overlays, and the PDF work would still be ahead of you.

Shipping macOS and Linux is a packaging and platform-API job, not a new stack. Tauri already builds for those targets; only the Windows NSIS installer is configured (`src-tauri/tauri.conf.json`). Two commands are still Windows-only in `src-tauri/src/lib.rs`:

- `reveal_in_folder` opens Explorer with `/select`.
- `open_url` launches the link through `rundll32` and `url.dll,FileProtocolHandler`.

Signing identities are stored with DPAPI (`src-tauri/src/signing.rs`). Those need Finder or `xdg-open`, and the macOS Keychain or Linux Secret Service. The web view on Linux is WebKitGTK, so that is the port to test first. WKWebView on macOS is the closer match to WebView2.

## Where speed and capability are lost

Page rasterization in the web view is the display bottleneck. Search notes this explicitly: canvas rasterization remains the bottleneck, and text extraction follows the same lazy rules (`features/feature-search-text.md`).

A save rebuilds the whole file in pdf-lib (`buildOutputDoc()` in `src/pdf-engine.js`) instead of writing an incremental update. Consequences already recorded in the feature notes:

- Opening an already-signed PDF and saving it drops the existing signature. The app warns about this.
- One cryptographic signature per save. Multi-signer files need sequential incremental updates.
- Optional content and some form and font details do not survive the rebuild. pdf-lib regenerates field appearances with a standard font.
- A redaction flattens the entire page to a PNG (`rasterizeRedactedPage()`, 2×, long edge capped at 3000px) so covered glyphs are not extractable. Vector quality on that page is gone. If rasterization fails, the save draws opaque boxes and the text stays in the content stream.
- XFA forms are unsupported. pdf-lib cannot write them.

## The better PDF core

Put a native library behind Tauri commands and leave the interface as it is. Feed the existing text layer from character boxes instead of pdf.js `getTextContent()`.

| Engine | License vs this MIT app | What you gain |
|---|---|---|
| **PDFium** for raster, text, and forms, plus **qpdf** for the file | PDFium is BSD. qpdf is Apache 2.0. Both fit this MIT app. | Faster, more correct rendering of hard pages. Structural edits and incremental saves without rewriting every object. Preserving an existing signature becomes possible. |
| **MuPDF** | AGPL, or a paid Artifex license. AGPL does not fit this app as it ships. | The largest jump in one library: rendering, annotations, real redaction (content removed, not a page photo), and incremental update. |
| **Apryse or Nutrient** | Commercial SDK | Editing, redaction, XFA, OCR, and signatures in one supported API. More than a lightweight editor needs. |

PDFium plus qpdf is the right next step. It stays free, stays cross-platform, and targets the two real gaps: render fidelity and save fidelity. MuPDF is the better engine if a commercial license is acceptable. It does redaction and annotations without the split the app has now.

The migration cost is in the overlay, not the window. Selection, find, highlights, and form widgets are built on pdf.js geometry (`src/preview.js`, `src/search.js`, `src/annotate.js`, `src/forms.js`). A native engine only pays off if those keep using the same top-left visual coordinates and the DOM stays.

## If the app stays on pdf.js and pdf-lib

The useful work is still in the save path and the platform holes, not a new UI toolkit:

- Move redaction rasterization and `buildOutputDoc()` off the UI thread into a Rust command.
- Add an incremental-update path for "sign only" and "form fill only" so a signed file is not rebuilt.
- Replace the Windows-only shell calls and DPAPI storage before turning on macOS and Linux bundles.

That improves save behavior and makes the app actually portable. It does not make complex pages rasterize faster, and it does not turn redaction into a content-stream edit. Those two need PDFium or MuPDF.
