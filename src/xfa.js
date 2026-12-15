import { XfaLayer } from '../node_modules/pdfjs-dist/build/pdf.mjs'
import { appState, dispatch } from './state.js'
import { decorateXfaSignatureBoxes, pendingXfaSignature, XFA_SIGNATURE_KEY } from './xfa-sign.js'
import { beginIncrementalUpdate, finishIncrementalUpdate } from './pdf-incremental.js'
import { addSignaturePlaceholder } from './pdf-signature.js'

// XFA forms (features/feature-xfa.md).
//
// An XFA form keeps its layout and data in XML inside the PDF. Its page content
// is only a "Please wait..." placeholder for viewers that cannot read XFA. pdf.js
// (opened with enableXfa) lays the form out as HTML, page by page; this module
// puts that HTML on the preview pages, thumbnails and print pages.
//
// Field edits live in appState.fieldValues under `xfa:${dataId}` (the id pdf.js
// gives the field's data node), so they are in undo history and mark the file
// edited like AcroForm edits. Before a save they are copied into pdf.js's
// annotationStorage, and pdf.js writes the form data back as an incremental
// update (saveXfaDocument).

export const XFA_KEY_PREFIX = 'xfa:'

export function xfaFieldKey(dataId) {
  return XFA_KEY_PREFIX + dataId
}

export function isXfaFieldKey(key) {
  return typeof key === 'string' && key.startsWith(XFA_KEY_PREFIX)
}

// Values typed into the page, by field key. An edit that came from the page
// needs no redraw; one that did not (undo, redo) does.
const typedValues = new Map()
// The field the last edit went to: typing on in the same field adds to one undo
// step; moving to another field (or leaving the form) starts a new one.
let lastEditedKey = null

export function resetXfaEditing() {
  typedValues.clear()
  lastEditedKey = null
}

export function endXfaEditGesture() {
  lastEditedKey = null
}

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

// What XfaLayer reads values from and writes edits to: appState.fieldValues
// first, then pdf.js's own storage (empty until a save), else the value in the
// form's data, which XfaLayer already has.
export function xfaStorageFor(pdfDoc) {
  return {
    getValue(id, defaultValue) {
      const key = xfaFieldKey(id)
      if (has(appState.fieldValues, key)) return { value: appState.fieldValues[key] }
      return pdfDoc?.annotationStorage ? pdfDoc.annotationStorage.getValue(id, defaultValue) : defaultValue
    },
    setValue(id, { value }) {
      const key = xfaFieldKey(id)
      typedValues.set(key, value)
      dispatch({ type: 'SET_FIELD_VALUE', key, value, history: key !== lastEditedKey })
      lastEditedKey = key
    },
  }
}

// True when an XFA field changed between two fieldValues objects other than by
// typing into the page, so the form on screen must be drawn again. Each typed
// value is used up here, so a redo back to the same text still redraws.
export function xfaValuesNeedRedraw(prev, next) {
  if (prev === next) return false
  // A signature added to or taken off a signature box.
  let redraw = (prev?.[XFA_SIGNATURE_KEY] ?? null) !== (next?.[XFA_SIGNATURE_KEY] ?? null)
  const keys = new Set([...Object.keys(prev || {}), ...Object.keys(next || {})])
  for (const key of keys) {
    if (!isXfaFieldKey(key)) continue
    const before = prev?.[key]
    const after = next?.[key]
    if (before === after && has(prev || {}, key) === has(next || {}, key)) continue
    const typed = has(next || {}, key) && typedValues.has(key) && typedValues.get(key) === after
    typedValues.delete(key)
    if (!typed) redraw = true
  }
  return redraw
}

// Links in the form open in the browser after the user confirms, like URI
// actions on AcroForm buttons.
const linkService = {
  addLinkAttributes(link, url) {
    if (!url) return
    link.href = '#'
    link.title = url
    link.addEventListener('click', async (e) => {
      e.preventDefault()
      const ok = await window.nativeAPI?.confirm?.(`Open this link in your browser?\n\n${url}`, 'Open link', 'Open link?')
      if (ok) window.nativeAPI?.openExternal?.(url)
    })
  },
}

// Lays one XFA page out into `host` at the scale of `viewport`. intent
// 'display' wires the fields to appState; 'print' gives inert fields.
export async function renderXfaPage(host, page, viewport, pdfDoc, intent = 'display') {
  const xfaHtml = await page.getXfa()
  host.replaceChildren()
  if (!xfaHtml) return false
  const layer = document.createElement('div')
  host.appendChild(layer)
  XfaLayer.render({
    viewport: viewport.clone({ dontFlip: true }),
    div: layer,
    xfaHtml,
    annotationStorage: xfaStorageFor(pdfDoc),
    linkService,
    intent,
  })
  decorateXfaSignatureBoxes(layer, intent)
  return true
}

// Copies the XFA edits into pdf.js's storage, where saveDocument() reads them.
export function applyXfaValuesToStorage(pdfDoc, fieldValues = appState.fieldValues) {
  const storage = pdfDoc.annotationStorage
  let count = 0
  for (const [key, value] of Object.entries(fieldValues)) {
    if (!isXfaFieldKey(key)) continue
    storage.setValue(key.slice(XFA_KEY_PREFIX.length), { value })
    count++
  }
  return count
}

// The file with the form data written back. pdf.js appends the changed
// datasets stream as an incremental update, so the original bytes (and any
// signatures over them) are kept. A pending signature (src/xfa-sign.js) is a
// second update on top: an invisible signature field named after the XFA
// field, which the shell signs last. Invisible, so pdf.js still treats the file
// as a pure XFA form, which Basic PDF shows and fills.
export async function saveXfaDocument(pdfDoc) {
  if (appState.security) {
    throw new Error('Basic PDF cannot save password-protected XFA forms yet.')
  }
  // pdf.js cannot save a form nobody typed in; the file is then unchanged.
  const edited = applyXfaValuesToStorage(pdfDoc)
  const bytes = edited ? await pdfDoc.saveDocument() : await pdfDoc.getData()
  const sig = pendingXfaSignature()
  if (!sig) return bytes
  const session = await beginIncrementalUpdate(bytes)
  const doc = session.doc
  addSignaturePlaceholder(doc, doc.getPage(0), null, { name: sig.signerLabel }, { fieldName: sig.som, invisible: true })
  const unsigned = await finishIncrementalUpdate(session)
  return window.nativeAPI.signPdf(unsigned, sig.identityId)
}
