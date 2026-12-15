export const PRIMARY_SOURCE_ID = 'primary'

export function normalizeRotation(angle) {
  const n = Number(angle) || 0
  const wrapped = ((n % 360) + 360) % 360
  return (Math.round(wrapped / 90) * 90) % 360
}

// width / height: the page's unrotated size in pt (pdf.js viewport at scale 1,
// rotation 0). Needed to carry overlays along when the page is rotated; entries
// without it keep their overlays where they are.
export function createPageEntry({ sourceId = null, originalIndex, rotation = 0, width, height } = {}) {
  const entry = {
    id: crypto.randomUUID(),
    sourceId,
    originalIndex,
    rotation: normalizeRotation(rotation),
  }
  if (width > 0 && height > 0) {
    entry.width = width
    entry.height = height
  }
  return entry
}

// Unrotated size of a pdf.js page, for createPageEntry(). Same space as the
// preview's viewport, so overlay coordinates and this size agree.
export function unrotatedPageSize(pdfjsPage) {
  try {
    const vp = pdfjsPage?.getViewport?.({ scale: 1, rotation: 0 })
    if (vp && vp.width > 0 && vp.height > 0) return { width: vp.width, height: vp.height }
  } catch {}
  return {}
}

// Stamps, highlights, redactions and markup are stored in the page's visual
// (rotated) top-left space. When a page turns, map them into the new visual
// space so they stay on the same content. W x H is the visual size before the
// turn; delta is clockwise.
function rotatePoint(x, y, delta, W, H) {
  if (delta === 90) return { x: H - y, y: x }
  if (delta === 180) return { x: W - x, y: H - y }
  if (delta === 270) return { x: y, y: W - x }
  return { x, y }
}

function rotateBox(r, delta, W, H) {
  const a = rotatePoint(r.x, r.y, delta, W, H)
  const b = rotatePoint(r.x + r.width, r.y + r.height, delta, W, H)
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  }
}

// Images and text stay upright: keep the size and move the centre.
function rotateUpright(item, delta, W, H) {
  const c = rotatePoint(item.x + item.width / 2, item.y + item.height / 2, delta, W, H)
  return { ...item, x: c.x - item.width / 2, y: c.y - item.height / 2 }
}

function rotateOverlay(item, delta, W, H) {
  // Text edits are in the page's own user space, which a turn doesn't change.
  if (item.type === 'textedit') return item
  if (Array.isArray(item.rects)) {
    return { ...item, rects: item.rects.map((r) => rotateBox(r, delta, W, H)) }
  }
  switch (item.type) {
    case 'rect':
    case 'ellipse':
      return { ...item, ...rotateBox(item, delta, W, H) }
    case 'line': {
      const p1 = rotatePoint(item.x1, item.y1, delta, W, H)
      const p2 = rotatePoint(item.x2, item.y2, delta, W, H)
      return { ...item, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y }
    }
    case 'draw':
      return { ...item, points: (item.points || []).map((p) => rotatePoint(p.x, p.y, delta, W, H)) }
    default:
      // Stamps (no type) and text boxes.
      if (item.width != null && item.height != null) return rotateUpright(item, delta, W, H)
      return item
  }
}

// items are already remapped to indices in newPages.
function rotateOverlaysWithPages(oldPages, newPages, items) {
  if (!items.length) return items
  const oldById = new Map(oldPages.map((p) => [p.id, p]))
  return items.map((item) => {
    const page = newPages[item.pageIndex]
    const before = page && oldById.get(page.id)
    if (!before || !(before.width > 0 && before.height > 0)) return item
    const delta = normalizeRotation((page.rotation || 0) - (before.rotation || 0))
    if (!delta) return item
    const quarter = normalizeRotation(before.rotation) % 180 !== 0
    const W = quarter ? before.height : before.width
    const H = quarter ? before.width : before.height
    return rotateOverlay(item, delta, W, H)
  })
}

function remapPageIndexed(oldPages, newPages, items) {
  if (!oldPages.length || !items.length) return items
  const idToNewIndex = new Map()
  for (let i = 0; i < newPages.length; i++) {
    const id = newPages[i]?.id
    if (id) idToNewIndex.set(id, i)
  }
  if (idToNewIndex.size === 0) return items
  return items
    .filter((s) => {
      const oldId = oldPages[s.pageIndex]?.id
      return oldId != null && idToNewIndex.has(oldId)
    })
    .map((s) => ({
      ...s,
      pageIndex: idToNewIndex.get(oldPages[s.pageIndex].id),
    }))
}

function remapSelection(oldPages, newPages, selectedPages) {
  const next = new Set()
  if (!selectedPages || selectedPages.size === 0) return next
  const idToNewIndex = new Map()
  for (let i = 0; i < newPages.length; i++) {
    const id = newPages[i]?.id
    if (id) idToNewIndex.set(id, i)
  }
  if (idToNewIndex.size === 0) return selectedPages
  for (const idx of selectedPages) {
    const id = oldPages[idx]?.id
    if (id != null && idToNewIndex.has(id)) next.add(idToNewIndex.get(id))
  }
  return next
}

function remapFocusedPage(oldPages, newPages, focusedPage) {
  const oldId = oldPages[focusedPage]?.id
  if (oldId) {
    const idx = newPages.findIndex((p) => p.id === oldId)
    if (idx >= 0) return idx
  }
  if (newPages.length === 0) return 0
  return Math.min(Math.max(0, focusedPage), newPages.length - 1)
}

export const appState = {
  filePath: null,
  // The document as the rest of the app reads it: decrypted when the file is
  // password protected, otherwise the file itself.
  fileBytes: null,
  // The file exactly as it was opened. Incremental saves append to it and
  // signature checks hash it.
  originalBytes: null,
  // Password protection of the open file (src/pdf-crypto.js), null if none.
  security: null,
  // What the document allows (security settings and certification), or null
  // when everything is allowed. See PERMISSION_FOR.
  permissions: null,
  // Pages as they were when the file was opened (incremental save needs them unchanged).
  openedPages: [],
  // Digital signatures already in the file: readDocumentSignatures() entries,
  // plus `check` (the shell's verify result) once it is known.
  docSignatures: [],
  // DocMDP level of a certification signature (1, 2 or 3), or null.
  docMdp: null,
  // Signature fields nobody has signed yet.
  emptySignatureFields: 0,
  // sourceId -> { bytes }. Inserted PDFs are stored here as separate sources;
  // primary bytes live on appState.fileBytes. buildOutputDoc merges across all
  // sources at save time.
  sources: {},
  pages: [],
  signatures: [],
  annotations: [],
  // Fillable form widgets: `${sourceId}:${originalIndex}` -> true (per source page).
  formFields: {},
  // True when the open file is an XFA form (src/xfa.js): its pages are shown as
  // the HTML pdf.js builds from the form, its fields can be filled, and
  // everything else that changes the document is refused (XFA_BLOCKED).
  xfa: false,
  // User edits to form fields: `${sourceId}:${fieldName}` -> value.
  fieldValues: {},
  // Text recognized by OCR on image-only pages, per source page:
  // `${sourceId}:${originalIndex}` -> pdf.js-shaped TextContent ({ items, styles }).
  // Not part of undo history; cleared when a file is opened or closed.
  ocrText: {},
  selectedPages: new Set(),
  focusedPage: 0,
  zoom: null,
  dirty: false,
  // Bumped by every document edit. A save compares it before and after the
  // write, so an edit made while the file was being written stays unsaved.
  editRevision: 0,
  placementSig: null,
  selectedSig: null,
  selectedAnnotation: null,
  loading: false,
  history: {
    past: [],
    future: [],
  },
}

const MAX_HISTORY = 50

// Which permission an edit needs when the document restricts changes.
export function permissionFor(action) {
  switch (action.type) {
    case 'INSERT_PAGES':
    case 'SET_PAGE_ORDER':
    case 'SET_ROTATION':
      return 'assemble'
    case 'ADD_SIGNATURE':
      // Placing a digital signature is "signing"; a picture stamp changes the page.
      return action.signature?.digital ? 'fillForms' : 'annotate'
    case 'ADD_ANNOTATION':
      return action.annotation?.type === 'redact' ? 'modify' : 'annotate'
    case 'SET_FIELD_VALUE':
      return 'fillForms'
    case 'SET_OCR_TEXT':
      // Recognized text is written into the page.
      return 'modify'
    default:
      return null
  }
}

// Edits an XFA document cannot take: its pages are built from the form's XML,
// so only field values (SET_FIELD_VALUE) can be saved back into it.
const XFA_BLOCKED = new Set([
  'INSERT_PAGES', 'SET_PAGE_ORDER', 'SET_ROTATION', 'ADD_SIGNATURE', 'ADD_ANNOTATION', 'SET_OCR_TEXT',
])

export function xfaBlocks(action) {
  if (!appState.xfa) return false
  if (XFA_BLOCKED.has(action.type)) return true
  return action.type === 'SET_PLACEMENT_SIG' && !!action.dataUrl
}

let permissionDeniedHandler = null

// fn(permission, action): called instead of applying an edit the document forbids.
export function setPermissionDeniedHandler(fn) {
  permissionDeniedHandler = fn
}

export function isAllowed(permission) {
  return !appState.permissions || appState.permissions[permission] !== false
}

const listeners = new Set()

export function subscribe(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function notify() {
  for (const fn of listeners) {
    try { fn() } catch (err) { console.error(err) }
  }
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj))
}

function snapshot() {
  return deepClone({
    pages: appState.pages,
    signatures: appState.signatures,
    annotations: appState.annotations,
    fieldValues: appState.fieldValues,
  })
}

function markEdited() {
  appState.dirty = true
  appState.editRevision++
}

function pushHistory() {
  appState.history.past.push(snapshot())
  if (appState.history.past.length > MAX_HISTORY) {
    appState.history.past.shift()
  }
  appState.history.future = []
}

export function dispatch(action) {
  if (xfaBlocks(action)) {
    try { permissionDeniedHandler?.('xfa', action) } catch (err) { console.error(err) }
    return
  }
  const needed = permissionFor(action)
  if (needed && !isAllowed(needed)) {
    try { permissionDeniedHandler?.(needed, action) } catch (err) { console.error(err) }
    return
  }
  switch (action.type) {
    case 'OPEN_FILE': {
      appState.filePath = action.path
      appState.fileBytes = action.bytes
      appState.originalBytes = action.originalBytes || action.bytes
      appState.security = action.security || null
      appState.permissions = action.permissions || null
      appState.openedPages = action.pages.map((p) => ({ ...p }))
      appState.docSignatures = action.docSignatures || []
      appState.docMdp = action.docMdp ?? null
      appState.emptySignatureFields = action.emptySignatureFields || 0
      appState.sources = {}
      appState.pages = action.pages
      appState.signatures = []
      appState.annotations = []
      appState.formFields = action.formFields || {}
      appState.xfa = !!action.xfa
      appState.fieldValues = {}
      appState.ocrText = {}
      appState.selectedPages = action.pages.length > 0 ? new Set([0]) : new Set()
      appState.focusedPage = 0
      appState.dirty = false
      appState.placementSig = null
      appState.selectedSig = null
      appState.selectedAnnotation = null
      appState.zoom = null
      appState.history.past = []
      appState.history.future = []
      break
    }
    case 'CLOSE_FILE': {
      appState.filePath = null
      appState.fileBytes = null
      appState.originalBytes = null
      appState.security = null
      appState.permissions = null
      appState.openedPages = []
      appState.docSignatures = []
      appState.docMdp = null
      appState.emptySignatureFields = 0
      appState.sources = {}
      appState.pages = []
      appState.signatures = []
      appState.annotations = []
      appState.formFields = {}
      appState.xfa = false
      appState.fieldValues = {}
      appState.ocrText = {}
      appState.selectedPages = new Set()
      appState.focusedPage = 0
      appState.dirty = false
      appState.placementSig = null
      appState.selectedSig = null
      appState.selectedAnnotation = null
      appState.zoom = null
      appState.loading = false
      appState.history.past = []
      appState.history.future = []
      break
    }
    case 'SET_LOADING': {
      appState.loading = Boolean(action.loading)
      break
    }
    case 'ADD_SOURCE': {
      appState.sources = { ...appState.sources, [action.sourceId]: { bytes: action.bytes } }
      break
    }
    case 'SET_FILE_BYTES': {
      appState.fileBytes = action.bytes
      break
    }
    case 'SHIFT_SIGNATURES_AFTER': {
      const shift = (s) =>
        s.pageIndex >= action.fromIndex
          ? { ...s, pageIndex: s.pageIndex + action.delta }
          : s
      appState.signatures = appState.signatures.map(shift)
      appState.annotations = appState.annotations.map(shift)
      break
    }
    case 'INSERT_PAGES': {
      // Snapshot BEFORE any mutation so undo restores pages and the
      // pre-shift signature positions together.
      pushHistory()
      if (action.sourceId && action.sourceBytes) {
        appState.sources = {
          ...appState.sources,
          [action.sourceId]: { bytes: action.sourceBytes },
        }
      }
      if (action.formFields) {
        appState.formFields = { ...appState.formFields, ...action.formFields }
      }
      const oldPages = appState.pages
      appState.signatures = remapPageIndexed(oldPages, action.pages, appState.signatures)
      appState.annotations = remapPageIndexed(oldPages, action.pages, appState.annotations)
      appState.selectedPages = remapSelection(oldPages, action.pages, appState.selectedPages)
      appState.pages = action.pages
      appState.focusedPage =
        action.focusedPage != null
          ? action.focusedPage
          : remapFocusedPage(oldPages, action.pages, appState.focusedPage)
      if (appState.selectedAnnotation && !appState.annotations.some((a) => a.id === appState.selectedAnnotation)) {
        appState.selectedAnnotation = null
      }
      markEdited()
      break
    }
    case 'SET_PAGE_ORDER': {
      pushHistory()
      const oldPages = appState.pages
      appState.signatures = rotateOverlaysWithPages(oldPages, action.pages,
        remapPageIndexed(oldPages, action.pages, appState.signatures))
      appState.annotations = rotateOverlaysWithPages(oldPages, action.pages,
        remapPageIndexed(oldPages, action.pages, appState.annotations))
      appState.selectedPages = remapSelection(oldPages, action.pages, appState.selectedPages)
      appState.focusedPage = remapFocusedPage(oldPages, action.pages, appState.focusedPage)
      appState.pages = action.pages
      if (appState.selectedSig && !appState.signatures.some((s) => s.id === appState.selectedSig)) {
        appState.selectedSig = null
      }
      if (appState.selectedAnnotation && !appState.annotations.some((a) => a.id === appState.selectedAnnotation)) {
        appState.selectedAnnotation = null
      }
      markEdited()
      break
    }
    case 'SET_ROTATION': {
      pushHistory()
      const indices = new Set(action.indices)
      const oldPages = appState.pages
      appState.pages = appState.pages.map((p, i) =>
        indices.has(i) ? { ...p, rotation: action.rotation } : p
      )
      appState.signatures = rotateOverlaysWithPages(oldPages, appState.pages, appState.signatures)
      appState.annotations = rotateOverlaysWithPages(oldPages, appState.pages, appState.annotations)
      markEdited()
      break
    }
    case 'ADD_SIGNATURE': {
      pushHistory()
      appState.signatures = [...appState.signatures, action.signature]
      markEdited()
      break
    }
    case 'MOVE_SIGNATURE': {
      appState.signatures = appState.signatures.map((s) =>
        s.id === action.id ? { ...s, x: action.x, y: action.y } : s
      )
      markEdited()
      break
    }
    case 'RESIZE_SIGNATURE': {
      appState.signatures = appState.signatures.map((s) =>
        s.id === action.id
          ? { ...s, x: action.x, y: action.y, width: action.width, height: action.height }
          : s
      )
      markEdited()
      break
    }
    case 'COMMIT_SIGNATURE_TRANSFORM': {
      // Snapshot AFTER the live transform so undo restores the pre-drag state.
      // The drag handler should call pushHistorySnapshot BEFORE first mutation.
      break
    }
    case 'PUSH_HISTORY_SNAPSHOT': {
      pushHistory()
      break
    }
    case 'DELETE_SIGNATURE': {
      pushHistory()
      appState.signatures = appState.signatures.filter((s) => s.id !== action.id)
      if (appState.selectedSig === action.id) appState.selectedSig = null
      markEdited()
      break
    }
    case 'SET_SELECTED_PAGES': {
      appState.selectedPages = action.pages
      break
    }
    case 'SET_FOCUSED_PAGE': {
      appState.focusedPage = action.page
      break
    }
    case 'SET_ZOOM': {
      appState.zoom = action.zoom
      break
    }
    case 'SET_DIRTY': {
      appState.dirty = action.dirty
      break
    }
    case 'SET_PLACEMENT_SIG': {
      appState.placementSig = action.dataUrl
      break
    }
    case 'SET_SELECTED_SIG': {
      appState.selectedSig = action.id
      if (action.id) appState.selectedAnnotation = null
      break
    }
    case 'ADD_ANNOTATION': {
      pushHistory()
      appState.annotations = [...appState.annotations, action.annotation]
      markEdited()
      break
    }
    case 'UPDATE_ANNOTATION': {
      if (!appState.annotations.some((a) => a.id === action.id)) break
      pushHistory()
      appState.annotations = appState.annotations.map((a) =>
        a.id === action.id ? { ...a, ...action.changes, id: a.id } : a
      )
      markEdited()
      break
    }
    case 'DELETE_ANNOTATION': {
      pushHistory()
      appState.annotations = appState.annotations.filter((a) => a.id !== action.id)
      if (appState.selectedAnnotation === action.id) appState.selectedAnnotation = null
      markEdited()
      break
    }
    case 'DELETE_ANNOTATIONS': {
      pushHistory()
      const ids = new Set(action.ids || [])
      appState.annotations = appState.annotations.filter((a) => !ids.has(a.id))
      if (ids.has(appState.selectedAnnotation)) appState.selectedAnnotation = null
      markEdited()
      break
    }
    case 'SET_SELECTED_ANNOTATION': {
      appState.selectedAnnotation = action.id
      if (action.id) appState.selectedSig = null
      break
    }
    case 'SET_FIELD_VALUE': {
      if (action.history) pushHistory()
      appState.fieldValues = { ...appState.fieldValues, [action.key]: action.value }
      markEdited()
      break
    }
    case 'SET_SIGNATURE_CHECKS': {
      // checks[i] belongs to docSignatures[i]; ignored if another file was opened meanwhile.
      if (action.originalBytes !== appState.originalBytes) break
      appState.docSignatures = appState.docSignatures.map((s, i) => ({ ...s, check: action.checks[i] || s.check }))
      break
    }
    case 'SET_OCR_TEXT': {
      // action.results: { [`${sourceId}:${originalIndex}`]: TextContent }
      if (!action.results || !Object.keys(action.results).length) break
      appState.ocrText = { ...appState.ocrText, ...action.results }
      markEdited()
      break
    }
    case 'SET_FILE_PATH': {
      appState.filePath = action.path
      break
    }
    case 'UNDO': {
      if (appState.history.past.length === 0) break
      appState.history.future.unshift(snapshot())
      const prev = appState.history.past.pop()
      appState.pages = prev.pages
      appState.signatures = prev.signatures
      appState.annotations = prev.annotations || []
      appState.fieldValues = prev.fieldValues || {}
      // Clear selections that may be invalid.
      appState.selectedPages = new Set()
      if (appState.focusedPage >= appState.pages.length) {
        appState.focusedPage = Math.max(0, appState.pages.length - 1)
      }
      appState.selectedSig = null
      appState.selectedAnnotation = null
      markEdited()
      break
    }
    case 'REDO': {
      if (appState.history.future.length === 0) break
      appState.history.past.push(snapshot())
      const next = appState.history.future.shift()
      appState.pages = next.pages
      appState.signatures = next.signatures
      appState.annotations = next.annotations || []
      appState.fieldValues = next.fieldValues || {}
      appState.selectedPages = new Set()
      if (appState.focusedPage >= appState.pages.length) {
        appState.focusedPage = Math.max(0, appState.pages.length - 1)
      }
      appState.selectedSig = null
      appState.selectedAnnotation = null
      markEdited()
      break
    }
    default:
      console.warn('Unknown action', action)
  }
  notify()
}
