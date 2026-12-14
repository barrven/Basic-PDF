// OCR: turning Tesseract lines into pdf.js text items, choosing which pages to
// recognize, the SET_OCR_TEXT reducer, and writing recognized text on save.
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { installMocks, installNativeAPI, calls, resetCalls } from './helpers/mocks.mjs'
import { makePdf, load, pageContent } from './helpers/pdf.mjs'

installMocks()
const { appState, dispatch, PRIMARY_SOURCE_ID } = await import('../src/state.js')
const ocr = await import('../src/ocr.js')
const engine = await import('../src/pdf-engine.js')
const { textItemVisualRect } = await import('../src/annotate.js')

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} != ${b}`)

// pdf.js viewport.convertToPdfPoint for a 600x800 pt page at `scale`.
const upright = (scale) => (x, y) => [x / scale, 800 - y / scale]
// The same page with /Rotate 90 (shown 800 wide, 600 tall).
const rotated90 = (scale) => (x, y) => [y / scale, x / scale]

const line = (over = {}) => ({
  text: 'Hello world\n',
  confidence: 90,
  bbox: { x0: 100, y0: 200, x1: 500, y1: 240 },
  baseline: { x0: 100, y0: 232, x1: 500, y1: 232, has_baseline: true },
  ...over,
})

describe('lineToTextItem', () => {
  test('maps an upright line to a horizontal item on its baseline', () => {
    const item = ocr.lineToTextItem(line(), upright(2))
    assert.equal(item.str, 'Hello world')
    assert.equal(item.fontName, ocr.OCR_FONT_NAME)
    const [a, b, c, d, e, f] = item.transform
    near(b, 0, 'no skew')
    near(c, 0, 'no skew')
    near(a, d, 'square glyph scale')
    near(a, 20, 'font size: (232 - 200) / 0.8 px at scale 2')
    near(e, 50, 'x')
    near(f, 800 - 116, 'baseline y')
    near(item.width, 200, 'width in pt')
  })

  test('the item lands back on the recognized box in visual space', () => {
    const item = ocr.lineToTextItem(line(), upright(2))
    const viewport = { scale: 1, transform: [1, 0, 0, -1, 0, 800] }
    const r = textItemVisualRect(item, viewport)
    near(r.x, 50, 'left')
    near(r.width, 200, 'width')
    // The glyph box starts a font size above the baseline: at or just above
    // the top of the recognized box (100), never below it.
    assert.ok(r.y <= 100 && r.y >= 90, `top ${r.y}`)
  })

  test('follows a rotated page: text runs along +y in user space', () => {
    const item = ocr.lineToTextItem(line(), rotated90(2))
    const [a, b, c, d, e, f] = item.transform
    near(a, 0, 'a')
    near(b, 20, 'b')
    near(c, -20, 'c')
    near(d, 0, 'd')
    near(e, 116, 'x')
    near(f, 50, 'y')
    near(item.width, 200, 'width')
  })

  test('uses 80% of the box when there is no baseline', () => {
    const item = ocr.lineToTextItem(line({ baseline: { has_baseline: false } }), upright(1))
    near(item.transform[5], 800 - 232, 'baseline y')
  })

  test('drops empty, low-confidence and degenerate lines', () => {
    assert.equal(ocr.lineToTextItem(line({ text: '  \n' }), upright(1)), null)
    assert.equal(ocr.lineToTextItem(line({ confidence: ocr.MIN_LINE_CONFIDENCE - 1 }), upright(1)), null)
    assert.equal(ocr.lineToTextItem(line({ bbox: { x0: 5, y0: 5, x1: 5, y1: 20 } }), upright(1)), null)
  })

  test('collapses runs of whitespace', () => {
    assert.equal(ocr.lineToTextItem(line({ text: 'a   b\tc\n' }), upright(1)).str, 'a b c')
  })
})

describe('blocksToTextContent', () => {
  test('flattens blocks → paragraphs → lines into items with the OCR style', () => {
    const blocks = [
      { paragraphs: [{ lines: [line({ text: 'one' }), line({ text: '' })] }, { lines: [line({ text: 'two' })] }] },
      { paragraphs: [{ lines: [line({ text: 'three', confidence: 5 })] }] },
    ]
    const content = ocr.blocksToTextContent(blocks, upright(1))
    assert.deepEqual(content.items.map((i) => i.str), ['one', 'two'])
    assert.deepEqual(content.styles[ocr.OCR_FONT_NAME], ocr.OCR_FONT_STYLE)
    assert.equal(ocr.blocksToTextContent(null, upright(1)).items.length, 0)
  })
})

describe('contentHasText', () => {
  test('ignores whitespace-only items', () => {
    assert.equal(ocr.contentHasText({ items: [{ str: ' ' }, { str: '' }] }), false)
    assert.equal(ocr.contentHasText({ items: [{ str: 'x' }] }), true)
    assert.equal(ocr.contentHasText(null), false)
  })
})

const page = (originalIndex, over = {}) => ({
  id: 'p' + originalIndex + Math.random(),
  sourceId: PRIMARY_SOURCE_ID,
  originalIndex,
  rotation: 0,
  width: 300,
  height: 400,
  ...over,
})

describe('findPagesNeedingOcr', () => {
  beforeEach(() => dispatch({ type: 'CLOSE_FILE' }))

  test('skips blank pages, pages already recognized, and duplicates', async () => {
    // The renderer stub reports no text on any page.
    const a = page(0)
    const b = page(1)
    const dup = { ...a, id: 'dup' }
    dispatch({ type: 'OPEN_FILE', path: 'C:\\scan.pdf', bytes: new Uint8Array(), pages: [a, page(-1), b, dup] })
    dispatch({ type: 'SET_OCR_TEXT', results: { [ocr.ocrKey(PRIMARY_SOURCE_ID, 1)]: { items: [] } } })
    const todo = await ocr.findPagesNeedingOcr()
    assert.deepEqual(todo.map((p) => p.originalIndex), [0])
  })
})

describe('SET_OCR_TEXT', () => {
  beforeEach(() => {
    dispatch({ type: 'CLOSE_FILE' })
    dispatch({ type: 'OPEN_FILE', path: 'C:\\scan.pdf', bytes: new Uint8Array(), pages: [page(0), page(1)] })
  })

  test('merges results, marks the document edited, and is not undone', () => {
    const rev = appState.editRevision
    dispatch({ type: 'SET_OCR_TEXT', results: { 'primary:0': { items: [{ str: 'a' }] } } })
    dispatch({ type: 'SET_OCR_TEXT', results: { 'primary:1': { items: [{ str: 'b' }] } } })
    assert.deepEqual(Object.keys(appState.ocrText).sort(), ['primary:0', 'primary:1'])
    assert.equal(appState.dirty, true)
    assert.equal(appState.editRevision, rev + 2)
    assert.equal(appState.history.past.length, 0)
  })

  test('an empty result set changes nothing', () => {
    const before = appState.ocrText
    dispatch({ type: 'SET_OCR_TEXT', results: {} })
    assert.equal(appState.ocrText, before)
    assert.equal(appState.dirty, false)
  })

  test('opening or closing a file clears results', () => {
    dispatch({ type: 'SET_OCR_TEXT', results: { 'primary:0': { items: [{ str: 'a' }] } } })
    dispatch({ type: 'OPEN_FILE', path: 'C:\\other.pdf', bytes: new Uint8Array(), pages: [page(0)] })
    assert.deepEqual(appState.ocrText, {})
    dispatch({ type: 'SET_OCR_TEXT', results: { 'primary:0': { items: [{ str: 'a' }] } } })
    dispatch({ type: 'CLOSE_FILE' })
    assert.deepEqual(appState.ocrText, {})
  })
})

describe('saving recognized text', () => {
  beforeEach(() => {
    resetCalls()
    installNativeAPI()
  })

  async function openScan(rotation = 0) {
    const bytes = await makePdf({ pages: 2, size: [600, 800], rotations: [rotation, 0] })
    dispatch({ type: 'CLOSE_FILE' })
    dispatch({
      type: 'OPEN_FILE', path: 'C:\\scan.pdf', bytes,
      pages: [page(0, { rotation, width: 600, height: 800 }), page(1, { width: 600, height: 800 })],
    })
  }

  async function save() {
    await engine.saveDocument('C:\\scan.pdf')
    assert.deepEqual(calls.errors, [], 'no error modal')
    return load(calls.saved[0].bytes)
  }

  const hex = (s) => '<' + Buffer.from(s, 'latin1').toString('hex').toUpperCase() + '>'

  test('writes each line as invisible text on its own page only', async () => {
    await openScan()
    const content = ocr.blocksToTextContent([{ paragraphs: [{ lines: [line()] }] }], upright(2))
    dispatch({ type: 'SET_OCR_TEXT', results: { 'primary:0': content } })
    const doc = await save()
    const first = pageContent(doc.getPage(0))
    assert.match(first, /3 Tr/)
    assert.ok(first.includes(hex('Hello world') + ' Tj'), 'line text')
    // Text matrix: stretched along x to the measured width, at the baseline.
    const m = first.match(/3 Tr[\s\S]*?([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) Tm/)
    assert.ok(m, 'has a text matrix')
    const [a, b, c, d, e, f] = m.slice(1).map(Number)
    assert.ok(Math.abs(b) < 1e-6 && Math.abs(c) < 1e-6)
    assert.ok(Math.abs(d - 20) < 1e-6)
    assert.ok(Math.abs(e - 50) < 1e-6 && Math.abs(f - 684) < 1e-6)
    assert.ok(a > 0)
    assert.doesNotMatch(pageContent(doc.getPage(1)), /3 Tr/)
  })

  test('keeps the text matrix in user space on a rotated page', async () => {
    await openScan(90)
    const content = ocr.blocksToTextContent([{ paragraphs: [{ lines: [line()] }] }], rotated90(2))
    dispatch({ type: 'SET_OCR_TEXT', results: { 'primary:0': content } })
    const doc = await save()
    assert.equal(doc.getPage(0).getRotation().angle, 90)
    const m = pageContent(doc.getPage(0)).match(/3 Tr[\s\S]*?([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) Tm/)
    const [a, b, c, d, e, f] = m.slice(1).map(Number)
    assert.ok(Math.abs(a) < 1e-6 && b > 0 && Math.abs(c + 20) < 1e-6 && Math.abs(d) < 1e-6)
    assert.ok(Math.abs(e - 116) < 1e-6 && Math.abs(f - 50) < 1e-6)
  })

  test('drops characters Helvetica cannot encode instead of failing', async () => {
    await openScan()
    const content = ocr.blocksToTextContent([{ paragraphs: [{ lines: [line({ text: 'Café 日本' })] }] }], upright(1))
    dispatch({ type: 'SET_OCR_TEXT', results: { 'primary:0': content } })
    const doc = await save()
    assert.ok(pageContent(doc.getPage(0)).includes(hex('Café ') + ' Tj'))
  })
})
