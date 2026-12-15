# Implementation guide: PDF form filling

**Status:** implemented (phases 1–3 below). The "As built" section directly below records what shipped and where it differs from the plan; the sections after it are the original plan and are kept for the reasoning. It covers the `../todos.md` item "add js form filling features."

Scope: **fill existing AcroForm fields** (text, checkbox, radio, dropdown, listbox) and save the values into the PDF. It does **not** cover authoring new form fields, XFA forms, PDF-embedded JavaScript (calculations/validation), or signature fields (a different concept from this app's existing image-stamp "Signatures" feature — naming collision to watch for in the UI).

No new dependencies are needed. Both libraries already in `package.json` support this:
- **pdf.js** (`pdfjs-dist` 4.10.38) exports `AnnotationLayer` from `build/pdf.mjs` and can report field data via `PDFDocumentProxy.getFieldObjects()`.
- **pdf-lib** (1.17.1) can read/write AcroForm values via `PDFDocument.getForm()`.

---

## As built

Files: `src/forms.js` (detection, widgets, edit events, redaction support), `src/forms-save.js` (pdf-lib: write values, rebuild AcroForm), plus hooks in `src/preview.js`, `src/pdf-engine.js`, `src/toolbar.js` (insert), `src/state.js` and `src/renderer.js` (`getPdfDocFor`).

Differences from the plan:

- **Widgets are hand-built DOM controls, not pdf.js `AnnotationLayer`.** `renderFormLayer()` reads `page.getAnnotations()` and positions an `<input>` / `<textarea>` / `<select>` per widget in `.annot-form-layer` using `viewport.convertToViewportRectangle`. Each control sits in an opaque `.form-widget` box because pdf.js still paints the field's original appearance on the canvas. No pdf.js CSS was copied.
- **Detection** uses `getFieldObjects()` (cheap, `null` for documents with no form) and records fillable pages in `appState.formFields`. XFA documents show a toast and get no widgets.
- **Values are written to the source document before `copyPages()`**, not to the output document. The output never has an AcroForm of its own, so the plan's `newDoc.getForm()` code would find nothing. `applyFieldValues()` runs in `getSrcDoc()`; afterwards `rebuildAcroForm()` recreates `/AcroForm /Fields` from the widgets that landed on output pages so the saved fields stay editable.
- **Leak fix not in the plan:** widgets carry a `/P` back-pointer, and `copyPages()` follows it. A field shared with a deleted page would pull that page's whole content into the saved file. `stripWidgetPageRefs()` removes `/P` from the source's widgets before copying.
- **Radio values** are pdf.js on-state names (`"0"`, `"1"`); `applyFieldValues()` maps them to pdf-lib option labels. Dropdown / list values are mapped from export to display values.
- **Redaction + form on one page (plan §6)**: neither blocked nor lossy. A flattened page is rendered by pdf.js with `annotationMode` `ENABLE_STORAGE` after `applyFormValuesToStorage()`, so the user's values are burned into the image. Fields on that page are no longer live afterwards. In the preview, a widget overlapped by a redaction is hidden.
- **Undo** coalesces typing into one step per focus; checkboxes, radios and selects push one step per change. Undo and redo rebuild the preview, which re-seeds the widgets from `fieldValues`.
- **Formatting and validation** (`src/form-format.js`, pure): the Format / Keystroke / Validate scripts pdf.js reports for a text field are matched against Acrobat's own calls (`AFDate_FormatEx` / `AFDate_Format(n)`, `AFTime_*`, `AFNumber_Format`, `AFPercent_Format`, `AFSpecial_Format` 0–3, `AFSpecial_KeystrokeEx` masks, `AFRange_Validate`) and their arguments read as data; no script runs. When the field loses focus (or Enter, or before save / print), the entry is reformatted: a date typed as `12/14/26`, `Dec 14 2026`, `2026-12-14` or `12142026` becomes the field's format (a missing year is this year), numbers get decimals, separators, currency and negative style, phone / ZIP / SSN get their punctuation. An entry that can't be read or is out of range opens a warning dialog naming the field (like Acrobat's "Invalid date/time" alert), the previous value comes back, and the cursor returns to the field. Date fields with a calendar date in their format get a calendar button that opens the system date picker (a hidden `<input type="date">`) and writes the chosen day in the field's format, keeping any time of day already there. Script arguments are decoded as JS strings, so Acrobat's `"\u0024"` currency reads as `$`. The **formatted text is what is stored** in `fieldValues` and saved as `/V` (Acrobat keeps the raw number in `/V` for number fields; storing the formatted text keeps the saved appearance right without regenerating it, and `numericValue()` reads it back for calculations). A raw value from the PDF is shown formatted until edited. Number / special fields refuse letters as they are typed. Calculated totals are written in their field's number format and read their inputs in theirs (a percent field counts as its fraction).
- **Required fields** (`/Ff` bit 2, `annot.required`) get a red outline while empty. Saving is not blocked, as in Acrobat Reader (only Submit enforces it there, and Submit is unsupported).

Not done: the flatten-on-save option (phase 4), and duplicated pages that carry a form save two fields with the same name (a spec gray area, see §7).

---

## 1. Detection on open

In `loadFromBytes()` (`src/pdf-engine.js`), after `setPrimarySource(bytes)`, call `pdfDoc.getFieldObjects()` (pdf.js). It resolves to `null` for a PDF with no AcroForm, or a map of field name → field metadata (type, page-relative rect, export values for radio/checkbox, current value) otherwise. Use this to populate initial state and to short-circuit all form UI when the document has none — most PDFs opened in this app will not have forms, so the fast path (`null`) must stay cheap.

Do the equivalent for any `INSERT_PAGES` source too, since an inserted PDF can carry its own form fields.

**XFA check:** `pdfDoc.isPureXfa` — if true, `getFieldObjects()` may be empty/unreliable and pdf-lib cannot write XFA fields at all. Detect this and disable form filling with a toast ("This PDF uses a form format that isn't supported"), same pattern as the existing error-modal/toast conventions in `src/main.js`.

---

## 2. Data model

Add to `appState` (`src/state.js`):

```js
formFields: [],      // static, derived from the loaded doc(s); see key scheme below
fieldValues: {},      // user edits: key -> value
```

**`formFields`** is *page-intrinsic content*, the same category as pdf.js text content — not a floating user-placed object like a signature stamp or annotation. Key it the same way `textContentCache` in `src/renderer.js` already does: by `` `${sourceId}:${originalIndex}` ``. At render/save time, look up which live `appState.pages` entries currently point at that `(sourceId, originalIndex)` pair. This sidesteps writing a whole new remap-on-reorder/insert/delete code path (the `remapPageIndexed` machinery `SET_PAGE_ORDER`/`INSERT_PAGES` use for signatures and annotations) — page reorder, insertion, and deletion all fall out for free because nothing here stores a raw `pageIndex`.

**`fieldValues`** holds only what the user has actually changed, keyed by `` `${sourceId}:${fieldName}` `` (fully-qualified AcroForm field name, namespaced by source — see §6 for why). This is intentionally *not* run through undo/redo's page/signature/annotation snapshot model at every keystroke; see §5.

Populate `formFields` once per source, right after detection in §1, via a new `dispatch({ type: 'SET_FORM_FIELDS', sourceId, fields })` that merges into the map rather than replacing it (so inserting a second PDF doesn't wipe the primary's fields).

---

## 3. Rendering

Add a sixth stack layer in `src/preview.js`'s per-page DOM (`renderPreviewInner()`), positioned above the redaction layer so widgets are clickable but redaction still visually and functionally wins where they'd overlap:

```
canvas → .annot-highlight-layer → .textLayer → .annot-redact-layer → .annot-form-layer → .signature-overlay-layer
```

Reuse pdf.js's own `AnnotationLayer` class (from `build/pdf.mjs`, the same module `TextLayer` already comes from) rather than hand-rolling `<input>` positioning:

```js
import { AnnotationLayer } from '../node_modules/pdfjs-dist/build/pdf.mjs'
```

Call it per visible page, alongside `renderPageTextLayer()` in `renderPageCanvas()`:

```js
const annotations = await page.getAnnotations({ intent: 'display' })
const layer = new AnnotationLayer({ div: formLayerEl, page, viewport, ... })
await layer.render({ annotations, renderForms: true, ... })
```

**CSS:** the app has no dependency on `web/pdf_viewer.css` (it hand-rolled `.textLayer` styling in `src/style.css` instead of using pdf.js's `web/pdf_viewer` bundle). Do the same here: copy just the `.annotationLayer` / `.textWidgetAnnotation` / `.buttonWidgetAnnotation` / `.choiceWidgetAnnotation` rules needed for text inputs, checkboxes, radios, and selects out of `node_modules/pdfjs-dist/web/pdf_viewer.css` into `src/style.css`, scoped under `.annot-form-layer`, and re-theme them to match this app's light/dark tokens (existing highlight/redact layers already do custom theming, e.g. `--render-error-bg`).

**Zoom/rotation:** the layer is rebuilt on every `renderPageCanvas()` call the same as the text layer, so it already tracks `view.scale` and `entry.rotation` correctly — no extra bookkeeping needed there.

**Freed pages:** `src/preview.js` releases the canvas and text layer of pages far from the viewport (`evictDistantPages()`) and re-renders them on return. The form layer must be cleared and rebuilt the same way, and each rebuilt widget must be seeded from `appState.fieldValues`, not from the PDF's stored value — otherwise what the user typed disappears when they scroll away and back. This is one more reason for option 2 in §4.

**CSP:** no changes needed. `AnnotationLayer` renders DOM, not scripts; `script-src 'self' 'wasm-unsafe-eval'` already covers pdf.js's own code, and no field carries executable content this app will honor (see §7).

---

## 4. Wiring field edits back into state

pdf.js's `AnnotationLayer` writes user input into its own `AnnotationStorage` (`pdfDoc.annotationStorage`), not into `appState`. Two ways to bridge that — recommend the second:

1. Read `annotationStorage` at save time. Simple, but couples the save path to pdf.js's live in-memory instance for the *primary* file, which conflicts with this app's existing pattern of building the saved doc from pdf-lib alone (`buildOutputDoc()` never touches pdf.js state). It would also make `dirty` tracking (which currently only flips on `dispatch`) miss form edits entirely unless you also poll `annotationStorage`.
2. **Listen to `AnnotationLayer`'s field-change events** (it fires DOM `input`/`change` on the widget elements it creates) and `dispatch({ type: 'SET_FIELD_VALUE', key, value })` from a new `src/forms.js` module, mirroring how `src/annotate.js` owns the annotate popover and `src/signature.js` owns placement mode. This keeps `appState.fieldValues` as the single source of truth, matching every other feature in this codebase, and `dirty` flips through the normal dispatch path.

`main.js`'s render loop needs one more diff clause: `fieldValues` changes don't need a full `renderPreview()` (the widget's own DOM already reflects what the user typed) — but do need `dirty` set, matching how `signatures`/`annotations` changes are handled today.

---

## 5. Undo/redo

`pushHistory()` snapshots `pages`, `signatures`, `annotations` on every discrete edit (capped at 50). Form field edits are effectively free-text keystrokes — snapshotting on every character the way `PUSH_HISTORY_SNAPSHOT` does once per signature-drag-start is the right shape, not once per keystroke. Recommend: push a history snapshot on `blur`/`change` of a widget (first edit since focus), not on every `input` event, the same "push once before first mutation in a gesture" pattern `src/preview.js`'s drag handlers already use for signature move/resize. Extend `snapshot()`/`UNDO`/`REDO` in `src/state.js` to include `fieldValues` alongside `pages`/`signatures`/`annotations`.

---

## 6. Save

New logic in `buildOutputDoc()` (`src/pdf-engine.js`), after pages are copied/rasterized but before the function returns:

```js
const form = newDoc.getForm()
for (const [key, value] of Object.entries(appState.fieldValues)) {
  const name = key.split(':').slice(1).join(':') // strip sourceId prefix
  try {
    const field = form.getField(name)
    if (field instanceof PDFTextField) field.setText(String(value))
    else if (field instanceof PDFCheckBox) value ? field.check() : field.uncheck()
    else if (field instanceof PDFRadioGroup) field.select(value)
    else if (field instanceof PDFDropdown) field.select(value)
    // PDFOptionList similarly
  } catch (err) {
    console.error('form field set failed', name, err)
  }
}
```

**Why namespace `fieldValues` keys by `sourceId`:** if the user inserts a second PDF that also has an AcroForm, its field names live in a *different* pdf-lib `PDFDocument` until `buildOutputDoc()` merges everything into `newDoc`. Field names are only required to be unique *within* one AcroForm — two independently-authored source PDFs can easily share a field name like `"Name"`. Keying user edits by source keeps them from cross-applying to the wrong document's field.

**Appearance streams:** pdf-lib regenerates a field's visual appearance when you call `setText()`/`select()`, which requires an embedded font. `form.updateFieldAppearances()` (called implicitly by the setters) defaults to Helvetica; if the field's original appearance used an embedded/non-standard font, the regenerated glyph rendering may not match the source PDF exactly. This is a known pdf-lib limitation, not something to solve here — flag it to the user only if it becomes a real complaint (e.g. via a toast on fields where the DA/font isn't a standard 14 font), don't build speculative handling.

**Interaction with redaction:** in `buildOutputDoc()`, any redaction on a page currently makes `canFlatten` true for that whole page, and the page is rasterized wholesale — `rasterizeRedactedPage()` renders it to a PNG and `newDoc.addPage([w, h])` + `drawImage()` builds a brand-new page object from that image. The source page's original content, including its AcroForm widget annotations, is not carried onto that new page at all. So a redaction *anywhere* on a page — even far from any field — silently drops every form field on that page from the saved output, along with whatever the user typed into them. This is a **page-level, all-or-nothing loss**, not a rect-overlap one: a fix that only hides/disables the widget under the redacted area (the pattern `applyRedactionTextLocks()` uses for text, useful for live preview UX — see §3/§8) does not prevent the save-time data loss, since flattening still drops every other field on that same page.

Options for save-time, roughly in order of effort:
1. **Refuse to flatten a page that has form fields.** Skip the `canFlatten` path for such pages and fall back to the existing catch-path behavior (`drawAnnotRectsOnPage()` draws an opaque box over the redaction rect instead of rasterizing). Cheapest, but the redacted text stays extractable from the content stream — which defeats the purpose of redaction. Only acceptable as an explicit, disclosed tradeoff (e.g. a save-time warning), not silently.
2. **Re-author the widgets onto the rasterized page.** After building the new image-backed page, re-create each field's widget annotation on it (position, appearance, value) and re-associate it with `newDoc`'s AcroForm. Preserves both redaction and form data, but is real work — essentially reimplementing per-field annotation placement independent of `copyPages()`.
3. **Treat "redaction + form fields on the same page" as unsupported for v1**: detect the combination and block save (or block the redaction) with a clear message, rather than silently losing data. Recommended starting point — see §9 phasing.

Whichever is chosen, this must not ship silently: a page that has both a redaction and one or more form fields either needs an explicit warning or a blocked save, never a quiet drop of field values.

**Flatten-on-save option:** many form-filling tools offer "flatten form" (bake values as static content, remove interactivity) as an explicit save option. `form.flatten()` in pdf-lib does this in one call. Worth a checkbox in the save flow eventually, but not required for a first version — leave fields live/editable by default, matching how other PDF viewers behave after filling.

---

## 7. Explicitly out of scope / risks to call out, not solve

- **XFA forms** — not supported by pdf-lib; detect and refuse (§1).
- **Field calculations/validation/JavaScript actions** (`/AA`, `/JS` dictionary entries) — this app will not execute PDF-embedded JS (consistent with the CSP's `script-src 'self'` and the general hardening posture of the shell in `src-tauri/src/lib.rs`). Filled fields simply won't recalculate dependent fields the way Acrobat would.
- **Digital signature fields** (`/FT /Sig`) — distinct from this app's existing "Signatures" feature (image stamps via `src/signature.js`). Do not attempt to support cryptographic signing; render such fields as non-interactive or hide them, and pick UI copy carefully so users don't confuse the two.
- **Duplicated pages with form fields.** `pdf-engine.js` already notes duplicate-page copies are independent (`// Fresh copy each time so duplicated pages don't share a reference`). Two widgets of the *same* AcroForm field placed on two duplicated pages will, after `copyPages()` runs per-page, likely end up as two separate field objects with an identical name in the output — a genuine pdf-lib/PDF-spec gray area (name collisions in a merged AcroForm), not something this guide has a clean answer for. Test this combination explicitly before shipping; don't assume it "just works."
- **Read-only / hidden fields** — pdf.js's field metadata from `getFieldObjects()` includes flags for these; skip rendering an interactive widget for them (render the flattened appearance only, same as a page with no form).

---

## 8. New/changed modules

| File | Change |
|------|--------|
| `src/state.js` | `formFields`, `fieldValues` on `appState`; `SET_FORM_FIELDS`, `SET_FIELD_VALUE` actions; include `fieldValues` in `snapshot()`/`UNDO`/`REDO` |
| `src/renderer.js` | expose `getFieldObjects()` lookup per source (mirrors existing `getPageTextContent` cache) |
| `src/pdf-engine.js` | detect forms/XFA on `loadFromBytes()` and `INSERT_PAGES`; write field values in `buildOutputDoc()`; guard the redaction flatten path against pages that carry form fields (§6) |
| `src/preview.js` | new `.annot-form-layer` per page, built from pdf.js `AnnotationLayer` in `renderPageCanvas()`; for live-editing UX, hide/disable widgets overlapping a redaction, mirroring `applyRedactionTextLocks()` (this is separate from — and does not by itself fix — the save-time page flatten issue in §6) |
| `src/forms.js` *(new)* | owns field-change listeners → `SET_FIELD_VALUE` dispatch, any "Reset form" action, mirrors `src/annotate.js` / `src/signature.js` shape |
| `src/main.js` | render-loop diff clause for `fieldValues` (dirty only, no restack) |
| `src/style.css` | trimmed/retheme copy of pdf.js's `.annotationLayer` widget CSS |
| `index.html` | no changes expected (CSP already permits what's needed; no new DOM chrome required unless a "Reset form" toolbar button is added) |

---

## 9. Suggested phasing

1. Text fields + checkboxes + radio groups (the common case), no flatten option, no redaction interplay handled yet (warn/skip that combo).
2. Dropdowns and listboxes.
3. Redaction + form-field interplay: block/warn on save for a page that has both (§6 option 3), plus hide/disable overlapping widgets in the live preview.
4. Flatten-on-save checkbox.
5. Everything in §7 stays explicitly unsupported unless a real need shows up.

## 10. Manual test plan

No test suite exists in this repo (`../CLAUDE.md`: "There is no test suite and no linter configured"), so verify by hand against a small set of sample PDFs covering: plain AcroForm with text/checkbox/radio/dropdown, a form with a non-embedded custom font (appearance regeneration check), an XFA form (should show the unsupported toast), a form PDF inserted into a primary document that also has forms with colliding field names, and a redacted page that also carries a field (§6 combo). Also re-verify existing find/highlight/redaction/signature flows still work on non-form PDFs, since `preview.js` and `pdf-engine.js` are both touched.
