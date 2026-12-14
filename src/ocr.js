// OCR for image-only (scanned) pages, with Tesseract running locally in a web
// worker. Nothing leaves the machine: the engine, its WASM core and the English
// model are bundled with the app (see COPIES in assemble-frontend.mjs).
//
// Recognized lines become pdf.js-shaped text items in the page's PDF user
// space, stored in appState.ocrText. renderer.getPageTextContent() serves them
// in place of the page's (empty) own text, so the text layer, find, highlight,
// redaction and outline work on a scan exactly as on a text PDF. On save,
// pdf-engine.js writes them into the page as invisible text.
import { appState, dispatch } from './state.js'
import { getPage, getNativeTextContent } from './renderer.js'
import { showToast, showErrorModal, showNotice, hideNotice, withDocumentLoading } from './main.js'

const TESSERACT_URL = new URL('../node_modules/tesseract.js/dist/tesseract.esm.min.js', import.meta.url).href
const WORKER_URL = new URL('../node_modules/tesseract.js/dist/worker.min.js', import.meta.url).href
// WebView2 (Chromium) has WASM SIMD, so ship only the SIMD LSTM build.
const CORE_URL = new URL('../node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js', import.meta.url).href
const LANG_URL = new URL('../node_modules/@tesseract.js-data/eng/4.0.0_best_int', import.meta.url).href

const OCR_LANG = 'eng'
const OEM_LSTM_ONLY = 1
// Rasterize at about 300 dpi, the resolution Tesseract is tuned for, but keep
// the long edge bounded so huge pages don't exhaust memory.
const OCR_DPI = 300
const OCR_MAX_EDGE = 4200
// Lines Tesseract is less sure of than this are usually specks or graphics.
export const MIN_LINE_CONFIDENCE = 30

export const OCR_FONT_NAME = 'basic-pdf-ocr'
export const OCR_FONT_STYLE = { fontFamily: 'sans-serif', ascent: 0.8, descent: -0.2, vertical: false }

export function ocrKey(sourceId, originalIndex) {
  return sourceId + ':' + originalIndex
}

// True when a pdf.js TextContent has at least one visible character.
export function contentHasText(content) {
  return (content?.items || []).some((item) => typeof item.str === 'string' && item.str.trim() !== '')
}

// Tesseract `blocks` output → flat list of lines.
export function linesFromBlocks(blocks) {
  const lines = []
  for (const block of blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) lines.push(line)
    }
  }
  return lines
}

// One recognized line → a pdf.js text item. `toPdf(x, y)` maps image pixels
// (top-left origin, the page as it was rendered for OCR) to PDF user space
// (pdf.js viewport.convertToPdfPoint). The item's transform runs along the
// line's baseline, so pages rendered at any rotation come out right.
export function lineToTextItem(line, toPdf) {
  const str = String(line?.text || '').replace(/\s+/g, ' ').trim()
  if (!str) return null
  if (typeof line.confidence === 'number' && line.confidence < MIN_LINE_CONFIDENCE) return null
  const b = line.bbox
  if (!b) return null
  const w = b.x1 - b.x0
  const h = b.y1 - b.y0
  if (!(w > 0) || !(h > 0)) return null

  // Baseline at the middle of the line; fall back to 80% down the box.
  let baseY = b.y0 + h * OCR_FONT_STYLE.ascent
  const bl = line.baseline
  if (bl && bl.has_baseline !== false && Number.isFinite(bl.y0) && Number.isFinite(bl.y1)) {
    const t = bl.x1 !== bl.x0 ? ((b.x0 + b.x1) / 2 - bl.x0) / (bl.x1 - bl.x0) : 0.5
    const y = bl.y0 + (bl.y1 - bl.y0) * t
    if (y > b.y0 + h * 0.3 && y <= b.y1 + 1) baseY = y
  }
  // Font size such that the ascent reaches the top of the box.
  const sizePx = Math.min(Math.max((baseY - b.y0) / OCR_FONT_STYLE.ascent, h * 0.5), h * 1.25)

  const p0 = toPdf(b.x0, baseY)
  const p1 = toPdf(b.x1, baseY)
  const pUp = toPdf(b.x0, baseY - sizePx)
  const ux = p1[0] - p0[0]
  const uy = p1[1] - p0[1]
  const vx = pUp[0] - p0[0]
  const vy = pUp[1] - p0[1]
  const width = Math.hypot(ux, uy)
  const size = Math.hypot(vx, vy)
  if (!(width > 0) || !(size > 0)) return null
  return {
    str,
    dir: 'ltr',
    width,
    height: size,
    transform: [(ux / width) * size, (uy / width) * size, vx, vy, p0[0], p0[1]],
    fontName: OCR_FONT_NAME,
    hasEOL: true,
  }
}

export function blocksToTextContent(blocks, toPdf) {
  const items = []
  for (const line of linesFromBlocks(blocks)) {
    const item = lineToTextItem(line, toPdf)
    if (item) items.push(item)
  }
  return { items, styles: { [OCR_FONT_NAME]: { ...OCR_FONT_STYLE } } }
}

// Source pages in the current document with no text of their own and no OCR
// result yet, in page order, each once (a duplicated page is recognized once).
export async function findPagesNeedingOcr(pages = appState.pages) {
  const seen = new Set()
  const out = []
  for (const entry of pages) {
    if (entry.originalIndex === -1 || !entry.sourceId) continue
    const key = ocrKey(entry.sourceId, entry.originalIndex)
    if (seen.has(key) || appState.ocrText[key]) continue
    seen.add(key)
    let content
    try {
      content = await getNativeTextContent(entry.sourceId, entry.originalIndex)
    } catch (err) {
      console.error('text check failed', err)
      continue
    }
    if (!contentHasText(content)) out.push(entry)
  }
  return out
}

let running = false

export function isOcrRunning() {
  return running
}

async function createOcrWorker() {
  const mod = await import(TESSERACT_URL)
  const Tesseract = mod.default || mod
  return Tesseract.createWorker(OCR_LANG, OEM_LSTM_ONLY, {
    workerPath: WORKER_URL,
    corePath: CORE_URL,
    langPath: LANG_URL,
    gzip: true,
    // Load the bundled model every time; don't copy it into IndexedDB.
    cacheMethod: 'none',
    // Load the worker from the app's origin instead of a blob: URL.
    workerBlobURL: false,
  })
}

async function recognizePage(worker, entry) {
  const page = await getPage(entry.sourceId, entry.originalIndex)
  const base = page.getViewport({ scale: 1, rotation: entry.rotation })
  const scale = Math.min(OCR_DPI / 72, OCR_MAX_EDGE / Math.max(base.width, base.height, 1))
  const viewport = page.getViewport({ scale, rotation: entry.rotation })
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.floor(viewport.width))
  canvas.height = Math.max(1, Math.floor(viewport.height))
  try {
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    await page.render({ canvasContext: ctx, viewport }).promise
    const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false })
    return blocksToTextContent(data?.blocks, (x, y) => viewport.convertToPdfPoint(x, y))
  } finally {
    canvas.width = canvas.height = 0
  }
}

// Edit → Recognize Text (OCR): run OCR on every image-only page of the open
// document. Each page's result is applied as soon as it is ready, so Cancel
// keeps the pages already done.
export async function recognizeText() {
  if (!appState.filePath || running || appState.loading) return
  const docPath = appState.filePath
  running = true
  let worker = null
  let cancelled = false
  let recognized = 0
  let empty = 0
  let failed = 0
  const cancelBtn = document.getElementById('loading-cancel')
  const onCancel = () => {
    cancelled = true
    // Stops a recognition in progress; the loop then sees `cancelled`.
    worker?.terminate().catch(() => {})
    worker = null
  }
  cancelBtn?.addEventListener('click', onCancel)
  try {
    const todo = await findPagesNeedingOcr()
    if (!todo.length) {
      showToast('Every page already has text. There is nothing to recognize.', 3500)
      return
    }
    await withDocumentLoading(async () => {
      const label = document.querySelector('#loading-overlay p')
      if (cancelBtn) cancelBtn.hidden = false
      if (label) label.textContent = 'Loading text recognition…'
      worker = await createOcrWorker()
      for (let i = 0; i < todo.length; i++) {
        if (cancelled || appState.filePath !== docPath) break
        if (label) label.textContent = `Recognizing text… page ${i + 1} of ${todo.length}`
        const entry = todo[i]
        let content
        try {
          content = await recognizePage(worker, entry)
        } catch (err) {
          if (cancelled) break
          console.error('OCR failed on a page', err)
          failed++
          continue
        }
        if (cancelled || appState.filePath !== docPath) break
        if (!content.items.length) {
          empty++
          continue
        }
        dispatch({ type: 'SET_OCR_TEXT', results: { [ocrKey(entry.sourceId, entry.originalIndex)]: content } })
        recognized++
      }
    }, 'Loading text recognition…')
    if (recognized) hideScanNotice()
    if (failed && !recognized) {
      showErrorModal('Text recognition failed. Try again, or check that the page images are readable.')
    } else if (cancelled) {
      showToast(recognized ? `Stopped. Recognized text on ${pageCount(recognized)}.` : 'Text recognition cancelled.', 3500)
    } else if (recognized) {
      showToast(`Recognized text on ${pageCount(recognized)}. Save to keep it in the file.`, 4500)
    } else {
      showToast('No text was found on the scanned pages.', 3500)
    }
  } catch (err) {
    console.error(err)
    showErrorModal('Text recognition could not start: ' + (err && err.message ? err.message : String(err)))
  } finally {
    cancelBtn?.removeEventListener('click', onCancel)
    if (cancelBtn) cancelBtn.hidden = true
    try { await worker?.terminate() } catch {}
    running = false
  }
}

function pageCount(n) {
  return n === 1 ? '1 page' : `${n} pages`
}

// After a file opens: if its first pages have no text at all, it is probably a
// scan, so point at OCR once. Does nothing while another notice is showing.
const SCAN_CHECK_PAGES = 3
const SCAN_NOTICE = 'This PDF looks like a scan, so its text can\'t be searched or selected. Use Edit → Recognize Text (OCR) to fix that.'
let suggestedFor = null

export async function suggestOcrIfScanned() {
  const docPath = appState.filePath
  if (!docPath) return
  // Once per opened file (Save As changes the path, not the document).
  if (appState.fileBytes && appState.fileBytes === suggestedFor) return
  suggestedFor = appState.fileBytes
  const sample = appState.pages.filter((p) => p.originalIndex !== -1).slice(0, SCAN_CHECK_PAGES)
  if (!sample.length) return
  for (const entry of sample) {
    try {
      const content = await getNativeTextContent(entry.sourceId, entry.originalIndex)
      if (contentHasText(content)) return
    } catch {
      return
    }
  }
  if (appState.filePath !== docPath || Object.keys(appState.ocrText).length) return
  const bar = document.getElementById('notice-bar')
  if (bar && !bar.hidden) return
  showNotice(SCAN_NOTICE)
}

function hideScanNotice() {
  const text = document.getElementById('notice-text')
  if (text && text.textContent === SCAN_NOTICE) hideNotice()
}
