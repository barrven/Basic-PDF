# OCR for scanned pages

**Status:** implemented (as built).

A scanned PDF is pictures of pages with no text stream, so the text layer, find, highlight and redaction have nothing to work with. Edit → Recognize Text (OCR) runs text recognition on those pages and gives them a real text layer.

## Engine

[Tesseract](https://github.com/tesseract-ocr/tesseract) through [tesseract.js](https://github.com/naptha/tesseract.js) 7 (Apache-2.0), running in a web worker inside the app. It is fully offline: nothing is downloaded at run time and no page image leaves the machine. Bundled (see `COPIES` in `src-tauri/scripts/assemble-frontend.mjs`), about 7 MB before installer compression:

| File | Size | Role |
|---|---|---|
| `tesseract.js/dist/tesseract.esm.min.js` | 64 KB | API, loaded with a dynamic `import()` the first time OCR runs |
| `tesseract.js/dist/worker.min.js` | 112 KB | Worker script, loaded from the app origin (`workerBlobURL: false`) |
| `tesseract.js-core/tesseract-core-simd-lstm.wasm.js` | 3.8 MB | WASM engine, SIMD + LSTM only (WebView2 has WASM SIMD) |
| `@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz` | 2.9 MB | English model (MIT), `cacheMethod: 'none'` so it is never copied to IndexedDB |

The CSP needs nothing new: the worker and model are same-origin (`worker-src 'self'`, `connect-src 'self'`) and WASM is already allowed (`'wasm-unsafe-eval'`).

Alternatives considered: Windows' built-in OCR (no size cost, but Windows-only, so it would have to be redone for the macOS/Linux port in `v3-plan.md`) and a cloud OCR service (page images would leave the machine, needs a key and a network).

## Flow (`src/ocr.js`)

1. **Which pages.** `findPagesNeedingOcr()` walks `appState.pages` and keeps each source page (`sourceId` + `originalIndex`, once even if duplicated) that is not blank, has no OCR result yet, and whose own text (`getNativeTextContent()`) has no visible character. Pages with any real text are never OCR'd, so a vector page is never given a duplicate text layer.
2. **Render.** Each page is drawn with pdf.js at its current rotation, at about 300 dpi (long edge capped at 4200 px), onto a white canvas.
3. **Recognize.** `worker.recognize(canvas, {}, { blocks: true })`. Lines with confidence under 30 are dropped as specks.
4. **Convert.** `lineToTextItem()` turns each line into a pdf.js text item in the page's **PDF user space**: it takes the line's baseline (or 80% down the box when Tesseract has none), maps three points through `viewport.convertToPdfPoint()`, and builds the item's `transform` along the baseline. That is the same space pdf.js uses for real text, so it lines up at any `/Rotate`, media-box origin or later rotation by the user. Items use one synthetic font style (`basic-pdf-ocr`, sans-serif).
5. **Apply.** Each page's `{ items, styles }` is dispatched as soon as it is done (`SET_OCR_TEXT`, keyed `${sourceId}:${originalIndex}` in `appState.ocrText`), so Cancel keeps the pages already recognized.

The loading overlay shows "Recognizing text… page N of M" with Cancel (which terminates the worker). The worker is terminated when the run ends, so its memory is released.

## How the rest of the app sees it

- `renderer.getPageTextContent()` returns the OCR result for a page when there is one, otherwise the PDF's own text. The text layer, find, highlight, redaction and `Ctrl+A` all read text through it, so they work on a recognized scan unchanged. The detected-headings outline reads through it too, but only picks up OCR text the next time it is built.
- `main.js` `render()` watches `appState.ocrText`: new results rebuild only those pages' text layers (`refreshPageTextLayers()` in `src/preview.js`, the canvas is left alone) and re-run an open find.
- `SET_OCR_TEXT` marks the document dirty and bumps `editRevision`. It is not part of undo history. Opening or closing a file clears it.
- When a file opens and its first three non-blank pages have no text, a notice suggests Edit → Recognize Text. It is shown once per opened file and not over another notice, and is hidden after a successful run.

## Saving

`buildOutputDoc()` in `src/pdf-engine.js`:

- **Page copied as is:** `addOcrTextToPage()` writes each line as invisible text (render mode 3, Helvetica, size 1, the item's transform as the text matrix, stretched along the baseline to the measured width). It goes into the copied page's own user space, so rotation and media-box offsets need no conversion. Characters Helvetica (WinAnsi) cannot encode are dropped.
- **Page flattened for a redaction:** `collectVisibleTextRuns()` uses the OCR items in place of `page.getTextContent()`, so recognized text outside the black boxes is put back on the flattened image the same way as real text.

Reopening a saved file finds real text on those pages, so they are not offered for OCR again.

## Limits

- English only. Another language is one more `.traineddata.gz` in `COPIES` and a language choice in the UI.
- Line-level items: selection and find highlights inside a line are spread evenly across the line's width, as for real text items.
- Quality depends on the scan. Skewed, low-resolution or handwritten pages recognize poorly. There is no deskew or preprocessing.
- Only pages with no text at all are recognized. A scan with a small real text stamp (for example a Bates number) is skipped.
- Not checked in Node: rendering and recognition need a canvas and a worker. `test/ocr.test.mjs` covers the conversion, page choice, reducer and save; a run in Chromium against the assembled frontend was checked by hand.
