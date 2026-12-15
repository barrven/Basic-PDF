// XFA forms: field values in appState, redraw decisions, blocked edits, and
// saving through real pdf.js (legacy build, which runs under Node).
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { installMocks, calls, resetCalls } from './helpers/mocks.mjs'
import { makeXfaPdf } from './helpers/pdf.mjs'

installMocks()
const { appState, dispatch, setPermissionDeniedHandler } = await import('../src/state.js')
const xfa = await import('../src/xfa.js')
const pdfjs = await import('../node_modules/pdfjs-dist/legacy/build/pdf.mjs')

const openXfa = (bytes) => pdfjs.getDocument({ data: bytes.slice(), enableXfa: true, verbosity: 0 }).promise

// The form's fields as pdf.js lays them out: [{ tag, type, dataId, value, on }].
async function xfaFields(doc, pageNumber = 1) {
  const html = await (await doc.getPage(pageNumber)).getXfa()
  const out = []
  ;(function walk(n) {
    if (!n) return
    const a = n.attributes
    if (a?.dataId) out.push({ tag: n.name, type: a.type, dataId: a.dataId, value: a.value, on: a.xfaOn, checked: a.checked })
    for (const c of n.children || []) walk(c)
  })(html)
  return out
}

function openState({ security = null } = {}) {
  dispatch({ type: 'CLOSE_FILE' })
  dispatch({
    type: 'OPEN_FILE', path: 'C:\\form.pdf', bytes: new Uint8Array(1), security, xfa: true,
    pages: [{ id: 'p1', sourceId: 'primary', originalIndex: 0, rotation: 0, width: 612, height: 792 }],
  })
  xfa.resetXfaEditing()
}

beforeEach(() => {
  resetCalls()
  openState()
})

describe('XFA field values', () => {
  test('the storage reads appState first, then pdf.js', () => {
    const storage = xfa.xfaStorageFor({ annotationStorage: { getValue: (id, d) => (id === 'B' ? { value: 'from pdf.js' } : d) } })
    dispatch({ type: 'SET_FIELD_VALUE', key: 'xfa:A', value: 'mine' })
    assert.deepEqual(storage.getValue('A', { value: null }), { value: 'mine' })
    assert.deepEqual(storage.getValue('B', { value: null }), { value: 'from pdf.js' })
    assert.deepEqual(storage.getValue('C', { value: null }), { value: null })
  })

  test('typing in one field is one undo step; another field or leaving starts a new one', () => {
    const storage = xfa.xfaStorageFor(null)
    storage.setValue('A', { value: 'a' })
    storage.setValue('A', { value: 'ab' })
    storage.setValue('B', { value: 'x' })
    xfa.endXfaEditGesture()
    storage.setValue('B', { value: 'xy' })
    assert.equal(appState.fieldValues['xfa:A'], 'ab')
    assert.equal(appState.fieldValues['xfa:B'], 'xy')
    assert.equal(appState.history.past.length, 3)
    assert.equal(appState.dirty, true)
    dispatch({ type: 'UNDO' })
    assert.equal(appState.fieldValues['xfa:B'], 'x')
  })

  test('only edits that did not come from the page need a redraw', () => {
    const storage = xfa.xfaStorageFor(null)
    let prev = appState.fieldValues
    storage.setValue('A', { value: 'typed' })
    assert.equal(xfa.xfaValuesNeedRedraw(prev, appState.fieldValues), false)
    prev = appState.fieldValues
    dispatch({ type: 'UNDO' })
    assert.equal(xfa.xfaValuesNeedRedraw(prev, appState.fieldValues), true, 'undo back to the file value')
    prev = appState.fieldValues
    dispatch({ type: 'REDO' })
    assert.equal(xfa.xfaValuesNeedRedraw(prev, appState.fieldValues), true, 'redo to the same typed text')
    assert.equal(xfa.xfaValuesNeedRedraw(appState.fieldValues, { ...appState.fieldValues, 'primary:x': 1 }), false, 'AcroForm keys are not ours')
  })

  test('renderXfaPage hands XfaLayer the page HTML, an unflipped viewport and the storage', async () => {
    const host = { replaceChildren() {}, appendChild() {} }
    globalThis.document = { createElement: () => ({}) }
    const viewport = { clone: (o) => ({ cloned: o }) }
    const page = { getXfa: async () => ({ name: 'div', children: [] }) }
    try {
      assert.equal(await xfa.renderXfaPage(host, page, viewport, null, 'print'), true)
    } finally {
      delete globalThis.document
    }
    const params = calls.xfaRenders.at(-1)
    assert.deepEqual(params.viewport, { cloned: { dontFlip: true } })
    assert.equal(params.intent, 'print')
    assert.equal(typeof params.annotationStorage.setValue, 'function')
  })
})

describe('XFA documents refuse other edits', () => {
  test('page, stamp, markup and OCR edits are refused with the XFA message', () => {
    const denied = []
    setPermissionDeniedHandler((permission, action) => denied.push([permission, action.type]))
    try {
      dispatch({ type: 'SET_ROTATION', indices: [0], rotation: 90 })
      dispatch({ type: 'SET_PAGE_ORDER', pages: [] })
      dispatch({ type: 'ADD_ANNOTATION', annotation: { id: 'h', type: 'highlight', pageIndex: 0, rects: [] } })
      dispatch({ type: 'ADD_SIGNATURE', signature: { id: 's', pageIndex: 0 } })
      dispatch({ type: 'SET_OCR_TEXT', results: { 'primary:0': { items: [] } } })
      dispatch({ type: 'SET_PLACEMENT_SIG', dataUrl: 'data:image/png;base64,' })
      dispatch({ type: 'SET_PLACEMENT_SIG', dataUrl: null })
      dispatch({ type: 'SET_FIELD_VALUE', key: 'xfa:A', value: 'ok' })
    } finally {
      setPermissionDeniedHandler(null)
    }
    assert.deepEqual(denied.map((d) => d[1]), ['SET_ROTATION', 'SET_PAGE_ORDER', 'ADD_ANNOTATION', 'ADD_SIGNATURE', 'SET_OCR_TEXT', 'SET_PLACEMENT_SIG'])
    assert.ok(denied.every((d) => d[0] === 'xfa'))
    assert.equal(appState.pages[0].rotation, 0)
    assert.equal(appState.fieldValues['xfa:A'], 'ok')
  })

  test('closing the file leaves XFA mode', () => {
    dispatch({ type: 'CLOSE_FILE' })
    assert.equal(appState.xfa, false)
  })
})

describe('saving an XFA form (real pdf.js)', () => {
  test('pdf.js lays the test form out', async () => {
    const doc = await openXfa(await makeXfaPdf({ name: 'Alice' }))
    assert.equal(doc.isPureXfa, true)
    const fields = await xfaFields(doc)
    assert.deepEqual(fields.map((f) => [f.tag, f.type, f.value]), [['input', 'text', 'Alice'], ['input', 'checkbox', '0']])
    await doc.destroy()
  })

  test('edited values are written back as an incremental update', async () => {
    const original = await makeXfaPdf({ name: 'Alice' })
    const doc = await openXfa(original)
    const [name, agree] = await xfaFields(doc)
    dispatch({ type: 'SET_FIELD_VALUE', key: xfa.xfaFieldKey(name.dataId), value: 'Bob' })
    dispatch({ type: 'SET_FIELD_VALUE', key: xfa.xfaFieldKey(agree.dataId), value: agree.on })
    const saved = await xfa.saveXfaDocument(doc)
    await doc.destroy()
    assert.ok(saved.length > original.length)
    assert.deepEqual(saved.slice(0, original.length), original, 'the original bytes are kept')

    const reopened = await openXfa(saved)
    const after = await xfaFields(reopened)
    assert.equal(after[0].value, 'Bob')
    assert.equal(after[1].checked, true)
    await reopened.destroy()
  })

  test('a password-protected XFA form is not saved', async () => {
    openState({ security: { owner: true } })
    await assert.rejects(xfa.saveXfaDocument({ annotationStorage: { setValue() {} }, saveDocument: async () => new Uint8Array() }), /password-protected/)
  })
})
