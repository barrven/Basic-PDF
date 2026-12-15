// XFA forms: field values in appState, redraw decisions, blocked edits, and
// saving through real pdf.js (legacy build, which runs under Node).
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { installMocks, calls, resetCalls } from './helpers/mocks.mjs'
import { makeXfaPdf, load } from './helpers/pdf.mjs'

installMocks()
const { appState, dispatch, setPermissionDeniedHandler } = await import('../src/state.js')
const xfa = await import('../src/xfa.js')
const xfaTemplate = await import('../src/xfa-template.js')
const { readDocumentSignatures } = await import('../src/pdf-signature.js')
const { BYTE_RANGE_PLACEHOLDER } = await import('../src/pdf-signature.js')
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

  test('a pending signature is added as an invisible field named after the XFA field, then signed', async () => {
    const original = await makeXfaPdf()
    const doc = await openXfa(original)
    const signed = []
    globalThis.window = { nativeAPI: { signPdf: async (bytes, identityId) => { signed.push({ bytes, identityId }); return bytes } } }
    try {
      dispatch({ type: 'SET_FIELD_VALUE', key: 'xfasig', value: { som: 'form1[0].#subform[0].Claim_Sig[0]', identityId: 'id-1', signerLabel: 'Pat Doe' } })
      const out = await xfa.saveXfaDocument(doc)
      await doc.destroy()
      assert.equal(signed.length, 1)
      assert.equal(signed[0].identityId, 'id-1')
      assert.deepEqual(out.slice(0, original.length), original, 'still appended to the original')
      assert.ok(new TextDecoder('latin1').decode(out).includes(BYTE_RANGE_PLACEHOLDER), 'placeholder for the shell')
      const fields = readDocumentSignatures(await load(out)).signatures
      assert.deepEqual(fields.map((f) => [f.fieldName, f.name]), [['form1[0].#subform[0].Claim_Sig[0]', 'Pat Doe']])
      // Invisible, so pdf.js still lays the form out.
      const reopened = await openXfa(out)
      assert.equal(reopened.isPureXfa, true)
      await reopened.destroy()
    } finally {
      delete globalThis.window
    }
  })

  test('a password-protected XFA form is not saved', async () => {
    openState({ security: { owner: true } })
    await assert.rejects(xfa.saveXfaDocument({ annotationStorage: { setValue() {} }, saveDocument: async () => new Uint8Array() }), /password-protected/)
  })
})

describe('XFA signature fields', () => {
  test('the template lists signature fields with their SOM name and caption', async () => {
    const template = xfaTemplate.readXfaTemplate(await load(await makeXfaPdf()))
    assert.match(template, /^<template/)
    assert.deepEqual(xfaTemplate.findXfaSignatureFields(template), [
      { name: 'Claim_Sig', som: 'form1[0].#subform[0].Claim_Sig[0]', caption: 'Signature of claimant' },
    ])
  })

  test('SOM names count same-named siblings; scripts, rich text and protos are skipped', () => {
    const t = `<template><subform name="form1"><subform name="Page"><field name="Sig"><ui><signature/></ui>
      <caption><value><exData contentType="text/html"><body><p>Sign <b>here</b> &amp; date</p></body></exData></value></caption></field>
      <script>if (a < b) { x = "<field name='Fake'><ui><signature/></ui></field>" }</script></subform>
      <subform name="Page"><field name="Sig"><ui><signature/></ui></field><field name="Name"><ui><textEdit/></ui></field></subform>
      <proto><field name="Proto"><ui><signature/></ui></field></proto></subform></template>`
    assert.deepEqual(xfaTemplate.findXfaSignatureFields(t), [
      { name: 'Sig', som: 'form1[0].Page[0].Sig[0]', caption: 'Sign here & date' },
      { name: 'Sig', som: 'form1[0].Page[1].Sig[0]', caption: '' },
    ])
  })

  test('boxes pdf.js laid out are matched to the fields by name and order', async () => {
    const doc = await openXfa(await makeXfaPdf())
    const fields = xfaTemplate.findXfaSignatureFields(xfaTemplate.readXfaTemplate(await load(await makeXfaPdf())))
    const map = xfaTemplate.mapXfaSignatureBoxes([await (await doc.getPage(1)).getXfa()], fields)
    await doc.destroy()
    assert.equal(map.size, 1)
    assert.equal([...map.values()][0].som, 'form1[0].#subform[0].Claim_Sig[0]')
    const twoSame = { children: [
      { attributes: { id: 'a', xfaName: 'Sig', class: ['xfaField'] }, children: [] },
      { attributes: { id: 'b', xfaName: 'Sig', class: ['xfaField'] }, children: [{ name: 'input' }] },
      { attributes: { id: 'c', xfaName: 'Sig', class: ['xfaField'] }, children: [] },
    ] }
    const m2 = xfaTemplate.mapXfaSignatureBoxes([twoSame], [{ name: 'Sig', som: 's0' }, { name: 'Sig', som: 's1' }])
    assert.deepEqual([...m2].map(([id, f]) => [id, f.som]), [['a', 's0'], ['c', 's1']])
  })

  test('adding or removing the signature redraws the form', () => {
    const prev = appState.fieldValues
    dispatch({ type: 'SET_FIELD_VALUE', key: 'xfasig', value: { som: 's', identityId: 'i', signerLabel: 'P' } })
    assert.equal(xfa.xfaValuesNeedRedraw(prev, appState.fieldValues), true)
  })
})
