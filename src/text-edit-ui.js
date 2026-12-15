// Edit Text tool (markup ribbon): click a line of the page's text, retype it,
// Enter or click away to keep it, Esc to cancel. Works on any text the text
// layer has, including OCR results on scanned pages. Also paints each page's
// edits in the preview (a `.text-edit-layer` just above the canvas).
// The model and save path are in text-edit.js / text-edit-save.js.
import { appState, dispatch, subscribe } from './state.js'
import { getPage, getPageTextContent } from './renderer.js'
import { getPageViewByIndex } from './preview.js'
import { showToast } from './main.js'
import {
  TEXT_EDIT_TYPE, textEditsOn, applyTextEdits, itemAtPoint, lineItemIndices, lineGeometry,
  pickStandardFont, cssFontFor, measureText, encodableText, editBox, sampleColors,
} from './text-edit.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

let editor = null // { input, view, edit (existing or draft), existing }
let opening = 0

export function initTextEdit() {
  const host = document.getElementById('preview-pages')
  if (!host) return
  new MutationObserver(() => paintAllTextEdits()).observe(host, { childList: true })
  let prevAnnots = null
  subscribe(() => {
    if (!appState.filePath) closeTextEditor(false)
    if (appState.annotations !== prevAnnots) {
      prevAnnots = appState.annotations
      paintAllTextEdits()
    }
  })
}

export function textEditorIsOpen() {
  return !!editor
}

// ─────────── Opening the editor ───────────

function canvasPoint(view, e) {
  const r = view.el.getBoundingClientRect()
  return [e.clientX - r.left, e.clientY - r.top]
}

async function pageAndViewport(view) {
  const entry = appState.pages[view.index]
  if (!entry || entry.originalIndex === -1) return null
  const page = await getPage(entry.sourceId, entry.originalIndex)
  const viewport = page.getViewport({ scale: view.scale || 1, rotation: entry.rotation })
  return { entry, page, viewport }
}

// The font pdf.js loaded for an item, once the page has been rendered.
function pdfjsFont(page, fontName) {
  try {
    if (page.commonObjs.has(fontName)) return page.commonObjs.get(fontName)
  } catch {}
  return null
}

// Corners of an edit's box in canvas pixels.
function boxCorners(edit, viewport) {
  const b = editBox(edit)
  const f = edit.frame
  return [[b.u0, b.v0], [b.u1, b.v0], [b.u1, b.v1], [b.u0, b.v1]].map(([u, v]) =>
    viewport.convertToViewportPoint(f.ox + u * f.ux + v * f.vx, f.oy + u * f.uy + v * f.vy))
}

function sampleLineColors(view, edit, viewport) {
  const canvas = view.canvas
  if (!canvas?.width) return { background: '#ffffff', color: '#000000' }
  const pts = boxCorners(edit, viewport)
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  const x0 = Math.max(0, Math.floor(Math.min(...xs)))
  const y0 = Math.max(0, Math.floor(Math.min(...ys)))
  const x1 = Math.min(canvas.width, Math.ceil(Math.max(...xs)))
  const y1 = Math.min(canvas.height, Math.ceil(Math.max(...ys)))
  if (x1 <= x0 || y1 <= y0) return { background: '#ffffff', color: '#000000' }
  const pad = 3
  const ox0 = Math.max(0, x0 - pad)
  const oy0 = Math.max(0, y0 - pad)
  const ox1 = Math.min(canvas.width, x1 + pad)
  const oy1 = Math.min(canvas.height, y1 + pad)
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const data = ctx.getImageData(ox0, oy0, ox1 - ox0, oy1 - oy0).data
    const w = ox1 - ox0
    const ring = []
    const inside = []
    for (let y = oy0; y < oy1; y++) {
      for (let x = ox0; x < ox1; x++) {
        const i = ((y - oy0) * w + (x - ox0)) * 4
        const target = x >= x0 && x < x1 && y >= y0 && y < y1 ? inside : ring
        target.push(data[i], data[i + 1], data[i + 2], data[i + 3])
      }
    }
    return sampleColors(ring, inside)
  } catch {
    return { background: '#ffffff', color: '#000000' }
  }
}

// Called by the markup tool dispatcher on a click with the Edit Text tool.
export async function startTextEditAt(view, e) {
  closeTextEditor(true)
  const token = ++opening
  const ctx = await pageAndViewport(view).catch(() => null)
  if (!ctx || token !== opening) return
  const { entry, page, viewport } = ctx
  const raw = await getPageTextContent(entry.sourceId, entry.originalIndex).catch(() => null)
  if (token !== opening) return
  const edits = textEditsOn(appState.annotations, view.index)
  const content = applyTextEdits(raw, edits)
  const items = content?.items || []
  const styles = content?.styles || {}
  const [px, py] = canvasPoint(view, e)
  const [x, y] = viewport.convertToPdfPoint(px, py)
  const hit = itemAtPoint(items, styles, x, y)
  if (hit < 0) {
    const scanned = !(raw?.items || []).some((it) => it.str?.trim())
    showToast(scanned
      ? 'This page has no text to edit. Run Edit → Recognize Text first.'
      : 'Click on a line of text to edit it.', 3000)
    return
  }

  const existing = items[hit].editId ? edits.find((a) => a.id === items[hit].editId) : null
  if (existing) {
    openEditor(view, viewport, existing, true)
    return
  }
  const indices = lineItemIndices(items, styles, hit)
  const geom = lineGeometry(items, styles, indices)
  if (!geom) return
  const first = items[indices[0]]
  const loaded = pdfjsFont(page, first.fontName)
  const font = pickStandardFont({
    name: loaded?.name || '',
    family: loaded?.fallbackName || styles[first.fontName]?.fontFamily || '',
    bold: loaded ? !!(loaded.bold || loaded.black) || undefined : undefined,
    italic: loaded ? !!loaded.italic || undefined : undefined,
  })
  const draft = {
    id: crypto.randomUUID(),
    type: TEXT_EDIT_TYPE,
    pageIndex: view.index,
    text: geom.original,
    font,
    ...geom,
  }
  Object.assign(draft, sampleLineColors(view, draft, viewport))
  openEditor(view, viewport, draft, false)
}

// The CSS matrix taking an edit's frame (u right, v up, in pt) to the page
// element's pixels, with v flipped so content can be laid out top-down.
function frameMatrix(edit, viewport) {
  const [a, b, c, d, e, f0] = viewport.transform
  const f = edit.frame
  return [
    a * f.ux + c * f.uy, b * f.ux + d * f.uy,
    -(a * f.vx + c * f.vy), -(b * f.vx + d * f.vy),
    a * f.ox + c * f.oy + e, b * f.ox + d * f.oy + f0,
  ]
}

function cssMatrix(m) {
  return `matrix(${m.map((v) => +v.toFixed(5)).join(',')})`
}

function openEditor(view, viewport, edit, existing) {
  const box = editBox(edit)
  const css = cssFontFor(edit.font)
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'text-edit-editor'
  input.spellcheck = false
  input.value = edit.text
  input.setAttribute('aria-label', 'Edit text')
  const height = box.v1 - box.v0
  Object.assign(input.style, {
    left: '0px',
    top: '0px',
    transformOrigin: '0 0',
    // Lay the input out in frame units: its top edge at the ascent line.
    transform: `${cssMatrix(frameMatrix(edit, viewport))} translate(${box.u0}px, ${-box.v1}px)`,
    height: height + 'px',
    lineHeight: height + 'px',
    fontSize: edit.size + 'px',
    fontFamily: css.family,
    fontWeight: css.weight,
    fontStyle: css.style,
    color: edit.color,
    background: edit.background,
  })
  const fit = () => {
    const w = Math.max(edit.origWidth, measureText(edit.font, input.value) * edit.size)
    input.style.width = w + (box.u1 - box.u0 - edit.origWidth) + edit.size + 'px'
  }
  input.addEventListener('input', fit)
  input.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      closeTextEditor(false)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      closeTextEditor(true)
    }
  })
  input.addEventListener('blur', () => closeTextEditor(true))
  // Hide this edit's own preview while it is being changed.
  view.el.querySelector(`.text-edit-layer [data-id="${edit.id}"]`)?.setAttribute('visibility', 'hidden')
  view.el.appendChild(input)
  editor = { input, view, edit, existing }
  fit()
  setTimeout(() => {
    input.focus()
    input.select()
  }, 0)
}

export function closeTextEditor(commit) {
  opening++
  if (!editor) return
  const { input, view, edit, existing } = editor
  editor = null
  const text = input.value.replace(/\s+$/, '')
  input.remove()
  view.el.querySelector(`.text-edit-layer [data-id="${edit.id}"]`)?.removeAttribute('visibility')
  if (!commit) return
  if (existing) {
    if (text === edit.text) return
    if (text === edit.original) dispatch({ type: 'DELETE_ANNOTATION', id: edit.id })
    else dispatch({ type: 'UPDATE_ANNOTATION', id: edit.id, changes: { text } })
    return
  }
  if (text === edit.original) return
  if (encodableText(edit.font, text) !== text) {
    showToast('Some characters can’t be written in the standard fonts and will be saved as “?”.', 4000)
  }
  dispatch({ type: 'ADD_ANNOTATION', annotation: { ...edit, text } })
}

// ─────────── Preview ───────────

function layerFor(view) {
  let layer = view.el.querySelector(':scope > .text-edit-layer')
  if (!layer) {
    layer = document.createElement('div')
    layer.className = 'text-edit-layer'
    view.canvas.after(layer)
  }
  return layer
}

function svgEl(name, attrs = {}) {
  const el = document.createElementNS(SVG_NS, name)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}

function editNode(edit, viewport) {
  const box = editBox(edit)
  const css = cssFontFor(edit.font)
  const svg = svgEl('svg', { class: 'text-edit-item', width: 1, height: 1, overflow: 'visible' })
  svg.dataset.id = edit.id
  svg.style.transform = cssMatrix(frameMatrix(edit, viewport))
  svg.appendChild(svgEl('rect', {
    x: box.u0, y: -box.v1, width: box.u1 - box.u0, height: box.v1 - box.v0, fill: edit.background || '#ffffff',
  }))
  const text = encodableText(edit.font, edit.text || '')
  if (text) {
    const t = svgEl('text', {
      x: 0,
      y: 0,
      'font-size': edit.size,
      'font-family': css.family,
      'font-weight': css.weight,
      'font-style': css.style,
      fill: edit.color || '#000000',
      textLength: measureText(edit.font, text) * edit.size,
      lengthAdjust: 'spacingAndGlyphs',
      style: 'white-space: pre',
    })
    t.textContent = text
    svg.appendChild(t)
  }
  return svg
}

async function paintPage(view) {
  const edits = textEditsOn(appState.annotations, view.index)
  const layer = view.el.querySelector(':scope > .text-edit-layer')
  if (!edits.length) {
    layer?.replaceChildren()
    return
  }
  const ctx = await pageAndViewport(view).catch(() => null)
  if (!ctx || getPageViewByIndex(view.index) !== view) return
  const target = layerFor(view)
  const editingId = editor?.view === view ? editor.edit.id : null
  target.replaceChildren(...textEditsOn(appState.annotations, view.index).map((edit) => {
    const node = editNode(edit, ctx.viewport)
    if (edit.id === editingId) node.setAttribute('visibility', 'hidden')
    return node
  }))
}

export function paintAllTextEdits() {
  const host = document.getElementById('preview-pages')
  if (!host) return
  for (const el of host.querySelectorAll(':scope > .preview-page')) {
    const view = getPageViewByIndex(Number(el.dataset.index))
    if (view) paintPage(view).catch((err) => console.error('text edit paint failed', err))
  }
}
