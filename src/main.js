import { appState, dispatch, subscribe } from './state.js'
import { initToolbar, updateToolbar, updatePageCounter, updateZoomLabel } from './toolbar.js'
import { initSidebar, renderThumbnails, updateSelectionStyles, scrollFocusedIntoView } from './sidebar.js'
import { initPreview, refreshXfaLayers, refreshPageTextLayers, refreshTextLayersAt, renderPreview, renderSignatureOverlays, renderAnnotationOverlays, scrollPreviewToFocused, whenPreviewIdle } from './preview.js'
import { initSignature, exitPlacementMode } from './signature.js'
import { initAnnotate } from './annotate.js'
import { initShortcuts } from './shortcuts.js'
import { initSearch, onSearchDocumentChanged } from './search.js'
import { initOsFileOpen } from './pdf-engine.js'
import { initTheme } from './theme.js'
import { initAbout } from './about.js'
import { initFeedback } from './feedback.js'
import { initShortcutsHelp } from './shortcuts-help.js'
import { initMenubar, updateMenubar } from './menubar.js'
import { initMarkup } from './markup.js'
import { initTextEdit } from './text-edit-ui.js'
import { isTextEdit } from './text-edit.js'
import { initOutline } from './outline.js'
import { initForms } from './forms.js'
import { initIdentities } from './identities.js'
import { initSecurityUi } from './security-ui.js'
import { suggestOcrIfScanned } from './ocr.js'
import { xfaValuesNeedRedraw } from './xfa.js'

// ─────────── Toast ───────────

let toastTimeout = null

export function showToast(message, ms = 2000) {
  const t = document.getElementById('toast')
  if (!t) return
  t.textContent = message
  t.hidden = false
  if (toastTimeout) clearTimeout(toastTimeout)
  toastTimeout = setTimeout(() => {
    t.hidden = true
    toastTimeout = null
  }, ms)
}

// Persistent, dismissible banner under the toolbar (unlike a toast it stays).
// action: optional { label, run } for a button in the banner.
let noticeAction = null

export function showNotice(message, action = null) {
  const bar = document.getElementById('notice-bar')
  const text = document.getElementById('notice-text')
  if (!bar || !text) return
  text.textContent = message
  const btn = document.getElementById('notice-action')
  noticeAction = action?.run || null
  if (btn) {
    btn.hidden = !action
    btn.textContent = action?.label || ''
  }
  bar.hidden = false
}

export function hideNotice() {
  const bar = document.getElementById('notice-bar')
  if (bar) bar.hidden = true
}

export function updateLoadingOverlay() {
  const el = document.getElementById('loading-overlay')
  if (el) el.hidden = !appState.loading
  const workspace = document.getElementById('workspace')
  if (workspace) workspace.setAttribute('aria-busy', appState.loading ? 'true' : 'false')
}

export async function withDocumentLoading(work, message) {
  const el = document.getElementById('loading-overlay')
  const label = el?.querySelector('p')
  const previous = label?.textContent
  if (label && message) label.textContent = message
  dispatch({ type: 'SET_LOADING', loading: true })
  try {
    return await work()
  } finally {
    try {
      await whenPreviewIdle()
    } catch (err) {
      console.error(err)
    }
    if (label && previous != null) label.textContent = previous
    dispatch({ type: 'SET_LOADING', loading: false })
  }
}

export function showErrorModal(message) {
  const eb = document.getElementById('error-modal-backdrop')
  const msg = document.getElementById('error-modal-message')
  if (msg) msg.textContent = message
  if (eb) eb.hidden = false
}

// ─────────── Render loop ───────────

let prevState = {
  pagesRef: null,
  signaturesRef: null,
  annotationsRef: null,
  ocrTextRef: null,
  fieldValuesRef: null,
  selectedPagesRef: null,
  focusedPage: -1,
  zoom: 'init',
  dirty: null,
  filePath: undefined,
  selectedSig: undefined,
  selectedAnnotation: undefined,
  pagesLength: -1,
  redactCount: -1,
  textEdits: new Map(),
}

function basename(p) {
  if (!p) return ''
  return p.split(/[\\/]/).pop()
}

function updateTitle() {
  const name = basename(appState.filePath)
  const fileEl = document.getElementById('filename')
  if (!appState.filePath) {
    document.title = 'Basic PDF'
    if (fileEl) fileEl.textContent = ''
  } else if (appState.dirty) {
    document.title = '● ' + name
    if (fileEl) fileEl.textContent = '● ' + name
  } else {
    document.title = name
    if (fileEl) fileEl.textContent = name
  }
}

export function render() {
  const pagesChanged = prevState.pagesRef !== appState.pages
  const focusedChanged = prevState.focusedPage !== appState.focusedPage
  const zoomChanged = prevState.zoom !== appState.zoom
  const sigsChanged = prevState.signaturesRef !== appState.signatures
  const annotsChanged = prevState.annotationsRef !== appState.annotations
  const selChanged = prevState.selectedPagesRef !== appState.selectedPages
  const dirtyChanged = prevState.dirty !== appState.dirty
  const fileChanged = prevState.filePath !== appState.filePath
  const selectedSigChanged = prevState.selectedSig !== appState.selectedSig
  const selectedAnnotChanged = prevState.selectedAnnotation !== appState.selectedAnnotation
  const lengthChanged = prevState.pagesLength !== appState.pages.length
  const redactCount = appState.annotations.filter((a) => a.type === 'redact').length
  const ocrChanged = prevState.ocrTextRef !== appState.ocrText
  // Text edits by id → page and text; a change rebuilds those pages' text layers.
  const textEdits = new Map()
  for (const a of appState.annotations) {
    if (isTextEdit(a)) textEdits.set(a.id, a.pageIndex + '\u0000' + a.text)
  }
  const editedPages = new Set()
  for (const [id, v] of textEdits) {
    if (prevState.textEdits.get(id) !== v) editedPages.add(Number(v.split('\u0000')[0]))
  }
  for (const [id, v] of prevState.textEdits) {
    if (textEdits.get(id) !== v) editedPages.add(Number(v.split('\u0000')[0]))
  }

  // Opening or closing a file ends a stamp placement, so its ghost never
  // carries over to the next document.
  if (fileChanged) exitPlacementMode()
  if (pagesChanged || fileChanged) {
    renderThumbnails().catch((e) => console.error(e))
  }
  if (pagesChanged || fileChanged || ocrChanged || editedPages.size || redactCount !== prevState.redactCount) {
    onSearchDocumentChanged()
  }
  if (pagesChanged || zoomChanged || fileChanged) {
    renderPreview().catch((e) => console.error(e))
  } else if (ocrChanged) {
    // New OCR text: rebuild only the text layers of the pages it belongs to.
    const prev = prevState.ocrTextRef || {}
    const changed = new Set(Object.keys(appState.ocrText).filter((k) => appState.ocrText[k] !== prev[k]))
    if (changed.size) refreshPageTextLayers(changed).catch((e) => console.error(e))
  }
  if (editedPages.size && !(pagesChanged || zoomChanged || fileChanged)) {
    refreshTextLayersAt(editedPages).catch((e) => console.error(e))
  }
  if (!(pagesChanged || zoomChanged || fileChanged) && appState.xfa &&
      xfaValuesNeedRedraw(prevState.fieldValuesRef, appState.fieldValues)) {
    // Undo / redo of an XFA field: the form on screen shows the old value.
    refreshXfaLayers().catch((e) => console.error(e))
  }
  if (!(pagesChanged || zoomChanged || fileChanged)) {
    if (sigsChanged || selectedSigChanged) renderSignatureOverlays()
    if (annotsChanged || selectedAnnotChanged) renderAnnotationOverlays()
  }
  if (fileChanged && appState.filePath) {
    suggestOcrIfScanned().catch((e) => console.error(e))
  }
  if (focusedChanged && !pagesChanged && !zoomChanged && !fileChanged) {
    scrollPreviewToFocused()
  }
  if (selChanged) {
    updateSelectionStyles()
  }
  if (focusedChanged || pagesChanged) {
    scrollFocusedIntoView()
  }
  if (focusedChanged || lengthChanged || fileChanged) {
    updatePageCounter()
  }
  if (zoomChanged || fileChanged) {
    updateZoomLabel()
  }
  if (dirtyChanged || fileChanged) {
    updateTitle()
  }
  updateLoadingOverlay()
  // Toolbar enable/disable depends on lots of things; just re-evaluate.
  updateToolbar()
  updateMenubar()

  prevState = {
    pagesRef: appState.pages,
    signaturesRef: appState.signatures,
    annotationsRef: appState.annotations,
    ocrTextRef: appState.ocrText,
    fieldValuesRef: appState.fieldValues,
    selectedPagesRef: appState.selectedPages,
    focusedPage: appState.focusedPage,
    zoom: appState.zoom,
    dirty: appState.dirty,
    filePath: appState.filePath,
    selectedSig: appState.selectedSig,
    selectedAnnotation: appState.selectedAnnotation,
    pagesLength: appState.pages.length,
    redactCount,
    textEdits,
  }
}

// ─────────── Boot ───────────

let lastSentDirty = null

function syncDirtyToMain() {
  if (!window.nativeAPI?.setDirty) return
  const dirty = !!appState.dirty
  if (dirty === lastSentDirty) return
  lastSentDirty = dirty
  window.nativeAPI.setDirty(dirty)
}

function init() {
  initTheme()
  initAbout()
  initFeedback()
  initShortcutsHelp()
  initMenubar()
  initToolbar()
  initSidebar()
  initOutline()
  initPreview()
  initMarkup()
  initTextEdit()
  document.getElementById('notice-close')?.addEventListener('click', hideNotice)
  document.getElementById('notice-action')?.addEventListener('click', () => noticeAction?.())
  initSecurityUi()
  initForms()
  initIdentities()
  initSignature()
  initAnnotate()
  initSearch()
  initShortcuts()

  subscribe(render)
  subscribe(syncDirtyToMain)

  // Initial render — empty state.
  render()
  syncDirtyToMain()

  initOsFileOpen()

  // Uncaught rejection toast.
  window.addEventListener('unhandledrejection', (e) => {
    console.error('unhandledrejection', e.reason)
    showToast('An unexpected error occurred.')
  })
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true })
} else {
  init()
}
