// Editing existing text: the content-stream glyph remover, the edit model
// (line picking, text with edits applied, font choice, colours), the reducer,
// and what saving writes. Saved files are read back with pdf.js (legacy build,
// which runs under Node) to check what a reader would actually extract.
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { installMocks, installNativeAPI, calls, resetCalls } from './helpers/mocks.mjs'
import { load, pageContent, PDFDocument, PDFName } from './helpers/pdf.mjs'
import { StandardFonts } from '../node_modules/pdf-lib/dist/pdf-lib.esm.js'
import { getDocument } from '../node_modules/pdfjs-dist/legacy/build/pdf.mjs'

installMocks()
const { appState, dispatch, PRIMARY_SOURCE_ID } = await import('../src/state.js')
const engine = await import('../src/pdf-engine.js')
const ce = await import('../src/content-edit.js')
const te = await import('../src/text-edit.js')

const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255)
const dec = (b) => String.fromCharCode(...b)

// Text items of every page, as pdf.js extracts them.
async function extract(bytes) {
  const doc = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise
  const pages = []
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent()
    pages.push(tc)
  }
  await doc.destroy()
  return pages
}
const joined = (tc) => tc.items.map((i) => i.str).join('|')

// One page with lines of Helvetica drawn by pdf-lib (no /Widths: exercises the
// standard-14 metrics path).
async function makeTextPdf(lines = [['Hello world', 20, 350], ['Keep me', 20, 300]], { rotation = 0 } = {}) {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const page = doc.addPage([300, 400])
  for (const [text, x, y] of lines) page.drawText(text, { x, y, size: 12, font })
  if (rotation) page.setRotation({ type: 'degrees', angle: rotation })
  return doc.save()
}

const horizBox = (x, y, w, size = 12) => ({ ox: x, oy: y, ux: 1, uy: 0, vx: 0, vy: 1, u0: 0, u1: w, v0: -0.2 * size, v1: 0.8 * size })

describe('parseContent', () => {
  test('reads literal strings with escapes and nested parentheses, hex strings and arrays', () => {
    const ops = ce.parseContent(enc('BT /F1 12 Tf (a\\(b\\) (c) \\101\\n) Tj [<4142> -20 (C)] TJ ET'))
    assert.deepEqual(ops.map((o) => o.op), ['BT', 'Tf', 'Tj', 'TJ', 'ET'])
    assert.equal(dec(ops[2].operands[0]), 'a(b) (c) A\n')
    const arr = ops[3].operands[0]
    assert.equal(dec(arr[0]), 'AB')
    assert.equal(arr[1], -20)
    assert.equal(dec(arr[2]), 'C')
  })

  test('skips inline image data and comments', () => {
    const ops = ce.parseContent(enc('q % a comment (Tj)\nBI /W 2 /H 1 /BPC 8 /CS /G ID \x00Tj) EI Q'))
    assert.deepEqual(ops.map((o) => o.op), ['q', 'BI', 'Q'])
  })

  test('records byte ranges from the first operand to the operator', () => {
    const src = 'q 1 0 0 1 5 5 cm Q'
    const ops = ce.parseContent(enc(src))
    assert.equal(src.slice(ops[1].start, ops[1].end), '1 0 0 1 5 5 cm')
  })
})

describe('removeGlyphsInBoxes', () => {
  // A simple font where every glyph is 500 units wide.
  const fonts = new Map([['F1', { twoByte: false, width: () => 500 }]])

  test('removes only the glyphs under the box and keeps later glyphs in place', () => {
    // "ABCD" at x=10, size 10: each glyph 5pt wide. Box over B and C.
    const src = enc('BT /F1 10 Tf 10 20 Td (ABCD) Tj ET')
    const { bytes, removed } = ce.removeGlyphsInBoxes(src, [horizBox(15, 20, 10, 10)], fonts)
    assert.deepEqual(removed, [2])
    assert.match(dec(bytes), /\[<41> -1000 <44>\] TJ/)
  })

  test('accounts for character and word spacing in the offset', () => {
    const src = enc('BT /F1 10 Tf 2 Tc 3 Tw 0 0 Td (A B) Tj ET')
    // Advances: A = 5+2 = 7, space = 5+2+3 = 10, B. Remove the space (x 7..17).
    const { bytes } = ce.removeGlyphsInBoxes(src, [horizBox(7, 0, 10, 10)], fonts)
    // -(500 + (2+3)*1000/10) = -1000
    assert.match(dec(bytes), /\[<41> -1000 <42>\] TJ/)
  })

  test('follows the CTM, text matrix and TJ kerning', () => {
    // Scaled 2x by cm; TJ moves B right by 1000 units (10pt text space = 20pt user).
    const src = enc('q 2 0 0 2 0 0 cm BT /F1 10 Tf 1 0 0 1 10 10 Tm [(A) -1000 (B)] TJ ET Q')
    // A at user x 20..30, B at 20+10+20 = 50..60.
    const { bytes, removed } = ce.removeGlyphsInBoxes(src, [horizBox(48, 20, 14, 20)], fonts)
    assert.deepEqual(removed, [1])
    assert.match(dec(bytes), /\[<41> -1500\] TJ/)
  })

  test("handles the ' and \" operators", () => {
    const src = enc('BT /F1 10 Tf 14 TL 0 100 Td (AB) Tj (CD) \' 1 2 (EF) " ET')
    // Line 2 at y=86, line 3 at y=72. Remove C and F.
    const boxes = [horizBox(0, 86, 5, 10), horizBox(5 + 2, 72, 7, 10)]
    const { bytes, removed } = ce.removeGlyphsInBoxes(src, boxes, fonts)
    assert.deepEqual(removed, [1, 1])
    const out = dec(bytes)
    assert.match(out, /T\* \[-500 <44>\] TJ/)
    assert.match(out, /1 Tw 2 Tc T\* \[<45> -700\] TJ/)
  })

  test('decodes two-byte codes for Type0 fonts', () => {
    const f2 = new Map([['F2', { twoByte: true, width: (c) => (c === 3 ? 1000 : 500) }]])
    const src = enc('BT /F2 10 Tf 0 0 Td <000300040003> Tj ET')
    // Glyphs: 3 (10pt), 4 (5pt), 3 (10pt). Remove the middle one.
    const { bytes } = ce.removeGlyphsInBoxes(src, [horizBox(10, 0, 5, 10)], f2)
    assert.match(dec(bytes), /\[<0003> -500 <0003>\] TJ/)
  })

  test('leaves text in an unknown font alone, and anything after it until repositioned', () => {
    const src = enc('BT /X 10 Tf 0 0 Td (AB) Tj /F1 10 Tf (CD) Tj 0 -20 Td (EF) Tj ET')
    const { bytes, removed } = ce.removeGlyphsInBoxes(src, [horizBox(0, 0, 100, 10), horizBox(0, -20, 100, 10)], fonts)
    assert.deepEqual(removed, [0, 2])
    assert.match(dec(bytes), /\(AB\) Tj \/F1 10 Tf \(CD\) Tj 0 -20 Td \[-1000\] TJ/)
  })

  test('returns the input untouched when nothing is hit', () => {
    const src = enc('BT /F1 10 Tf (AB) Tj ET')
    const { bytes } = ce.removeGlyphsInBoxes(src, [horizBox(500, 500, 10)], fonts)
    assert.equal(bytes, src)
  })
})

describe('fontInfo', () => {
  test('reads /W of a Type0 font and /Widths of a simple font', async () => {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const type0 = ctx.obj({
      Type: 'Font', Subtype: 'Type0', Encoding: 'Identity-H',
      DescendantFonts: [ctx.obj({ Type: 'Font', Subtype: 'CIDFontType2', DW: 600, W: [1, [100, 200], 10, 12, 300] })],
    })
    const info = ce.fontInfo(type0)
    assert.equal(info.twoByte, true)
    assert.deepEqual([0, 1, 2, 10, 12, 13].map(info.width), [600, 100, 200, 300, 300, 600])
    const simple = ce.fontInfo(ctx.obj({ Type: 'Font', Subtype: 'TrueType', FirstChar: 65, Widths: [10, 20] }))
    assert.deepEqual([65, 66, 67].map(simple.width), [10, 20, 0])
    assert.equal(ce.fontInfo(ctx.obj({ Type: 'Font', Subtype: 'Type3' })), null)
    assert.equal(ce.fontInfo(ctx.obj({ Type: 'Font', Subtype: 'Type0', Encoding: '90ms-RKSJ-H' })), null)
  })
})

describe('removeTextUnderBoxes on a real page', () => {
  test('pdf.js no longer extracts the removed word, and the rest stays put', async () => {
    const bytes = await makeTextPdf()
    const before = (await extract(bytes))[0]
    const doc = await load(bytes)
    const page = doc.getPage(0)
    const removed = ce.removeTextUnderBoxes(page, [horizBox(20, 350, 28)]) // "Hello"
    assert.deepEqual(removed, [5])
    const after = (await extract(await doc.save()))[0]
    const text = joined(after)
    assert.doesNotMatch(text, /Hello/)
    assert.match(text, /world/)
    assert.match(text, /Keep me/)
    const keep = (tc) => tc.items.find((i) => i.str.includes('Keep'))
    assert.deepEqual(keep(after).transform, keep(before).transform)
    const world = after.items.find((i) => i.str.includes('world'))
    // "world" is exactly where it was: after "Hello" and the space.
    assert.ok(Math.abs(world.transform[4] - (20 + te.measureText('Helvetica', 'Hello ') * 12)) < 0.01)
  })
})

describe('edit model', () => {
  const styles = { f: { fontFamily: 'sans-serif', ascent: 0.75, descent: -0.25 } }
  const item = (str, x, y, width, size = 10) => ({ str, transform: [size, 0, 0, size, x, y], width, height: size, fontName: 'f' })

  test('picks the whole line around a word, not the next column or line', () => {
    const items = [
      item('Total', 10, 100, 25), item('due:', 38, 100, 20), item('$40', 62, 100, 15),
      item('Other column', 200, 100, 60), item('Next line', 10, 85, 45),
    ]
    assert.deepEqual(te.lineItemIndices(items, styles, 1), [0, 1, 2])
    const g = te.lineGeometry(items, styles, [0, 1, 2])
    assert.equal(g.original, 'Total due: $40')
    assert.equal(g.frame.ox, 10)
    assert.equal(g.origWidth, 67)
    assert.equal(g.size, 10)
  })

  test('finds the item under a point', () => {
    const items = [item('Total', 10, 100, 25), item('Next', 10, 85, 20)]
    assert.equal(te.itemAtPoint(items, styles, 15, 103), 0)
    assert.equal(te.itemAtPoint(items, styles, 15, 87), 1)
    assert.equal(te.itemAtPoint(items, styles, 150, 103), -1)
  })

  test('text with edits applied drops the old line and adds the new one', () => {
    const items = [item('Total', 10, 100, 25), item('Next', 10, 85, 20)]
    const edit = {
      id: 'e1', type: 'textedit', pageIndex: 0, text: 'Sum', font: 'Helvetica', original: 'Total',
      ...te.lineGeometry(items, styles, [0]),
    }
    const out = te.applyTextEdits({ items, styles }, [edit])
    assert.deepEqual(out.items.map((i) => i.str), ['Next', 'Sum'])
    assert.equal(out.items[1].editId, 'e1')
    assert.ok(out.styles[out.items[1].fontName])
    const plain = te.applyTextEdits({ items, styles }, [edit], { replacements: false })
    assert.deepEqual(plain.items.map((i) => i.str), ['Next'])
  })

  test('maps PDF font names to the closest standard font', () => {
    assert.equal(te.pickStandardFont({ name: 'ABCDEF+TimesNewRomanPS-BoldMT' }), 'Times-Bold')
    assert.equal(te.pickStandardFont({ name: 'Calibri-Italic' }), 'Helvetica-Oblique')
    assert.equal(te.pickStandardFont({ name: 'NotoSans-Regular' }), 'Helvetica')
    assert.equal(te.pickStandardFont({ name: 'CourierNewPSMT' }), 'Courier')
    assert.equal(te.pickStandardFont({ name: '', family: 'serif' }), 'Times-Roman')
    assert.equal(te.pickStandardFont({ name: 'Arial', bold: true }), 'Helvetica-Bold')
  })

  test('samples the background and the text colour', () => {
    const px = (n, rgb) => Array.from({ length: n }, () => [...rgb, 255]).flat()
    const ring = px(40, [250, 240, 200])
    const inside = [...px(30, [250, 240, 200]), ...px(10, [20, 30, 140]), ...px(5, [130, 130, 170])]
    assert.deepEqual(te.sampleColors(ring, inside), { background: '#faf0c8', color: '#141e8c' })
    // No ink: black on light.
    assert.equal(te.sampleColors(ring, ring).color, '#000000')
  })

  test('measures and encodes with the standard font', () => {
    assert.equal(te.encodableText('Helvetica', 'Café 日本'), 'Café ??')
    assert.ok(Math.abs(te.measureText('Courier', 'abc') - 1.8) < 1e-9)
  })
})

describe('reducer', () => {
  const edit = { id: 'e1', type: 'textedit', pageIndex: 0, text: 'a', frame: { ox: 1, oy: 2, ux: 1, uy: 0, vx: 0, vy: 1 } }

  beforeEach(() => {
    dispatch({ type: 'CLOSE_FILE' })
    dispatch({
      type: 'OPEN_FILE', path: 'x.pdf', bytes: new Uint8Array(),
      pages: [{ id: 'p0', sourceId: PRIMARY_SOURCE_ID, originalIndex: 0, rotation: 0, width: 300, height: 400 }],
    })
  })

  test('UPDATE_ANNOTATION changes an annotation and can be undone', () => {
    dispatch({ type: 'ADD_ANNOTATION', annotation: edit })
    dispatch({ type: 'UPDATE_ANNOTATION', id: 'e1', changes: { text: 'b', id: 'nope' } })
    assert.equal(appState.annotations[0].text, 'b')
    assert.equal(appState.annotations[0].id, 'e1')
    dispatch({ type: 'UNDO' })
    assert.equal(appState.annotations[0].text, 'a')
  })

  test('UPDATE_ANNOTATION for an unknown id does nothing', () => {
    const before = appState.history.past.length
    dispatch({ type: 'UPDATE_ANNOTATION', id: 'missing', changes: { text: 'x' } })
    assert.equal(appState.history.past.length, before)
  })

  test('rotating the page leaves a text edit where it is (it is in user space)', () => {
    dispatch({ type: 'ADD_ANNOTATION', annotation: edit })
    dispatch({ type: 'SET_ROTATION', indices: [0], rotation: 90 })
    assert.deepEqual(appState.annotations[0].frame, edit.frame)
  })
})

describe('saving text edits', () => {
  beforeEach(() => {
    resetCalls()
    installNativeAPI()
  })

  async function open(bytes, rotation = 0) {
    dispatch({ type: 'CLOSE_FILE' })
    dispatch({
      type: 'OPEN_FILE', path: 'C:\\in.pdf', bytes,
      pages: [{ id: 'p0', sourceId: PRIMARY_SOURCE_ID, originalIndex: 0, rotation, width: 300, height: 400 }],
    })
  }

  async function editLine(bytes, text, pick = 'Hello', overrides = {}) {
    const tc = (await extract(bytes))[0]
    const idx = tc.items.findIndex((i) => i.str.includes(pick))
    const geom = te.lineGeometry(tc.items, tc.styles, te.lineItemIndices(tc.items, tc.styles, idx))
    const edit = {
      id: 'e-' + text, type: 'textedit', pageIndex: 0, text, font: 'Times-Bold',
      color: '#cc0000', background: '#ffffff', ...geom, ...overrides,
    }
    dispatch({ type: 'ADD_ANNOTATION', annotation: edit })
    return edit
  }

  async function save() {
    await engine.saveDocument('C:\\in.pdf')
    assert.deepEqual(calls.errors, [], 'no error modal')
    return calls.saved[0].bytes
  }

  test('the old line is gone from the file and the new text is there', async () => {
    const bytes = await makeTextPdf()
    await open(bytes)
    const edit = await editLine(bytes, 'Goodbye moon')
    assert.equal(edit.original, 'Hello world')
    const out = await save()
    const tc = (await extract(out))[0]
    const text = joined(tc)
    assert.doesNotMatch(text, /Hello|world/)
    assert.match(text, /Goodbye moon/)
    assert.match(text, /Keep me/)
    const item = tc.items.find((i) => i.str.includes('Goodbye'))
    assert.ok(Math.abs(item.transform[4] - 20) < 0.01 && Math.abs(item.transform[5] - 350) < 0.01)
    assert.equal(item.transform[0], 12)
    const doc = await load(out)
    const content = pageContent(doc.getPage(0))
    assert.match(content, /0\.8 0 0 rg/, 'text colour')
    assert.doesNotMatch(content, / re\s+f/, 'no cover box when the glyphs were removed')
    const fonts = doc.getPage(0).node.Resources().lookup(PDFName.of('Font'))
    const names = fonts.entries().map(([, ref]) => doc.context.lookup(ref).get(PDFName.of('BaseFont')).decodeText())
    assert.ok(names.includes('Times-Bold'))
  })

  test('an edit on a rotated page is written in the page’s own space', async () => {
    const bytes = await makeTextPdf(undefined, { rotation: 90 })
    await open(bytes, 90)
    await editLine(bytes, 'Turned')
    const out = await save()
    const doc = await load(out)
    assert.equal(doc.getPage(0).getRotation().angle, 90)
    const item = (await extract(out))[0].items.find((i) => i.str.includes('Turned'))
    assert.ok(Math.abs(item.transform[4] - 20) < 0.01 && Math.abs(item.transform[5] - 350) < 0.01)
  })

  test('text that cannot be removed (scanned page) is covered with the background colour', async () => {
    const bytes = await makeTextPdf([])
    await open(bytes)
    // OCR'd line: exists only as recognized text.
    const ocrItem = { str: 'Scanned line', dir: 'ltr', width: 70, height: 12, transform: [12, 0, 0, 12, 20, 350], fontName: 'basic-pdf-ocr', hasEOL: true }
    dispatch({ type: 'SET_OCR_TEXT', results: { 'primary:0': { items: [ocrItem], styles: { 'basic-pdf-ocr': { ascent: 0.8, descent: -0.2 } } } } })
    const geom = te.lineGeometry([ocrItem], {}, [0])
    dispatch({ type: 'ADD_ANNOTATION', annotation: { id: 'e', type: 'textedit', pageIndex: 0, text: 'Fixed line', font: 'Helvetica', color: '#000000', background: '#f0f0f0', ...geom } })
    const out = await save()
    const content = pageContent((await load(out)).getPage(0))
    assert.match(content, /0\.941\d* 0\.941\d* 0\.941\d* rg\s+1 0 0 1 20 350 cm\s+\S+ \S+ \S+ \S+ re\s+f/)
    const text = joined((await extract(out))[0])
    assert.match(text, /Fixed line/)
    assert.doesNotMatch(text, /Scanned line/, 'recognized text under the edit is not written')
  })

  test('characters outside the standard font are saved as "?"', async () => {
    const bytes = await makeTextPdf()
    await open(bytes)
    await editLine(bytes, 'Prix 5€ 日')
    const out = await save()
    assert.match(joined((await extract(out))[0]), /Prix 5€ \?/)
  })

  test('a page without edits keeps its text', async () => {
    const bytes = await makeTextPdf()
    await open(bytes)
    const out = await save()
    assert.match(joined((await extract(out))[0]), /Hello world/)
  })
})
