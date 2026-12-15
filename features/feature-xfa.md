# XFA forms (as built)

An XFA form keeps its layout and data in XML inside the PDF (`/AcroForm /XFA`). A
"dynamic" XFA file (`/NeedsRendering true`, no AcroForm fields) has only a
placeholder page ("Please wait... your PDF viewer may not be able to display this
type of document") for viewers that cannot read XFA. Government forms made with
Adobe LiveCycle Designer (for example DND 99) are often like this.

## How it works

- **Opening.** The primary file is opened in pdf.js with `enableXfa: true`
  (`src/renderer.js`). When `doc.isPureXfa` is true, `loadFromBytes()` opens the
  document in XFA mode (`appState.xfa`). The page list comes from pdf.js, which
  counts the form's laid-out pages, not the placeholder page pdf-lib sees.
  Inserted files are opened without XFA layout.
- **Display.** pdf.js turns each form page into an HTML tree (`page.getXfa()`);
  `renderXfaPage()` in `src/xfa.js` draws it with pdf.js `XfaLayer` into a
  `.xfa-host` div on top of the page in the preview stack. The canvas is left
  blank (the page content is only the placeholder) and no text layer is built.
  Thumbnails draw the same HTML (intent `print`, `inert`) over a blank canvas.
  Styles are `src/xfa.css`, copied from pdf.js `web/pdf_viewer.css`.
- **Filling.** `xfaStorageFor()` is the storage XfaLayer reads and writes. Edits
  go to `appState.fieldValues` under `xfa:${dataId}` through `SET_FIELD_VALUE`,
  so they mark the file edited and are in undo history (one step per field until
  focus leaves it). After undo / redo, `render()` asks `xfaValuesNeedRedraw()`
  and redraws the forms on screen (`refreshXfaLayers()`).
- **Saving.** `saveXfaDocument()` copies the values into pdf.js's
  `annotationStorage` and calls `saveDocument()`. pdf.js appends the changed
  datasets stream as an incremental update, so the original bytes, and existing
  signatures over them, are kept (`canSaveIncrementally()` is true in XFA mode).
- **Printing.** Each form page is laid out as HTML at its own size into
  `#print-root` (`printXfaDocument()`).
- **Everything else is refused.** In XFA mode `dispatch()` refuses page changes,
  stamps, highlights, redactions, markup, text edits and OCR (`xfaBlocks()` in
  `src/state.js`) with the `PERMISSION_DENIED.xfa` toast, because none of them
  can be written into a form whose pages are generated from XML.

## Not done

- Form scripts (JavaScript / FormCalc) do not run: calculated totals, "add row"
  buttons, and fields the form fills from other fields stay as the file has them.
- Password-protected XFA forms open but cannot be saved (the save says so).
- Find counts matches and goes to the page, but does not highlight them.
- Thumbnails do not update as fields are filled.
- An XFA form pdf.js cannot lay out still shows its placeholder page, with a toast.
