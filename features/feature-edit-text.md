# Edit existing text

**Status:** first increment implemented (as built). Remaining work is listed at the end.

Markup ribbon → **Edit text**. Click any line of the page's text, retype it, then press Enter or click away to keep it (Esc cancels). Clicking an edited line opens it again; typing the original text back removes the edit. Undo / redo cover edits like any other annotation. It works on any text the text layer has, including OCR results on scanned pages (`feature-ocr.md`).

## What gets edited

A click picks the pdf.js text item under the pointer, then widens it to the whole line (`lineItemIndices()` in `src/text-edit.js`): items with the same direction, a size within 35%, the same baseline (within a quarter of the size), and no gap wider than 1.2 em. So a table cell or another column is not swallowed, but a line split into several items (common) is edited as one.

## Model (`src/text-edit.js`)

An edit is an annotation `{ type: 'textedit', pageIndex, text, original, font, size, color, background, frame, origWidth, ascent, descent }`. Unlike the other annotations, its geometry is in the **source page's PDF user space** (the space of pdf.js text items and OCR results): `frame` is the line's baseline origin and unit vectors along (`u`) and up (`v`). A page rotation therefore doesn't move it, and `rotateOverlay()` in `state.js` passes it through. `UPDATE_ANNOTATION` changes an existing one (with undo).

- **Font.** The new text uses the closest standard-14 font (Helvetica, Times or Courier, bold / italic from the pdf.js font's name and flags, `pickStandardFont()`). The document's own font is usually a subset without the glyphs new text needs, so it is not reused. Characters the standard fonts can't encode (outside WinAnsi) are saved as `?`, and the editor says so.
- **Colours.** `sampleColors()` reads the rendered canvas around and inside the line: the background is the most common colour of a 3 px ring around the box, the text colour the mean of the inside pixels furthest from it.
- **Text everywhere else.** `applyTextEdits(content, edits)` drops the items under an edit and adds one item for its new text. The text layer (`preview.js`), find (`search.js`) and the redaction-flattened page's invisible text use it, so the edited line selects, copies and searches as its new text before saving.

## Preview (`src/text-edit-ui.js`)

A `.text-edit-layer` sits just above the canvas. Each edit is an SVG positioned with the frame-to-pixel matrix: a rectangle of the background colour over the original line, and the new text, stretched with `textLength` to the width it will have in the saved file. The editor is an `<input>` laid out with the same matrix, so it sits on the line at the line's size, font, colour and background.

## Save (`src/content-edit.js`, `src/text-edit-save.js`)

The original glyphs are **removed from the page's content stream**, not painted over, so the old text can't be selected, copied, searched or extracted from the saved file.

1. Right after the page is copied into the output document, `removeTextUnderBoxes()` decodes and joins its content streams and runs them through a small interpreter: `q`/`Q`/`cm`, `BT`, `Tf`, `Tc`, `Tw`, `Tz`, `TL`, `Ts`, `Td`, `TD`, `Tm`, `T*`, `Tj`, `TJ`, `'`, `"`; inline images and comments are skipped. It tracks where every glyph lands in user space (widths from the font's `/Widths`, the Type0 `/W` array, or standard-14 metrics for fonts without widths). A glyph whose centre is inside an edit's box is replaced by a TJ offset of exactly its own advance, so every glyph after it on the line keeps its position. Operators with nothing removed are copied byte for byte. The result is stored as one new Flate stream.
2. If an edit's box had no removable glyphs (text inside a form XObject, a Type3 font, a Type0 font with a non-Identity CMap, or a scan whose "text" is the image), the box is filled with the sampled background colour instead.
3. The new text is drawn in the chosen standard font, colour and size, with the line's frame as text matrix.
4. On an OCR'd page, recognized text under an edit is not written back as invisible text (the edit's visible text replaces it).
5. On a page with a redaction (flattened to an image), the edits are painted onto the canvas before the redaction boxes, and the invisible text uses the edited text.

If writing a page's edits throws, the save still completes and an error modal names the page.

## Tests

`test/text-edit.test.mjs`: the tokenizer (strings, escapes, inline images), glyph removal (partial runs, `Tc` / `Tw`, CTM, TJ kerning, `'` and `"`, two-byte codes, unknown fonts), `/W` and `/Widths` parsing, line picking, text with edits applied, font mapping, colour sampling, the reducer, and saves read back with pdf.js (legacy build, under Node): old text gone, new text at the right place and font, rotated pages, the cover fallback on an OCR'd page, unencodable characters.

## Not done yet

- Edits are one line at a time; text doesn't reflow into the next line, and a paragraph can't be edited as a block.
- Moving or resizing an edited line, and changing its font, size or colour (the values are kept in the annotation, there is just no UI yet).
- Reusing the document's own embedded font when it is not a subset (or embedding a matching system font) so the new text matches exactly; today it is the closest of Helvetica / Times / Courier.
- Non-Latin text in edits (needs an embedded Unicode font).
- Removing text inside form XObjects (it is covered instead), and vertical text.
- Adding a brand-new text line as real page text (the Text markup tool draws an annotation-style text box instead).
