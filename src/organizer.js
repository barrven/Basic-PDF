// Page organizer: a full-workspace grid of every page for reordering long
// documents without long sidebar drags. Tiles are rendered lazily through the
// shared render queue, keep their canvas across reorders, and share the page
// selection with the sidebar. Also holds the Move Pages dialog
// ("before / after page N"), opened from here and from the thumbnail menu.
import { appState, dispatch, isAllowed } from './state.js'
import { scheduleRender, RENDER_PRIORITY, PAGE_SIZE_A4 } from './renderer.js'
import { renderThumbCanvas, setDragBadge } from './sidebar.js'
import { deleteSelectedPages, rotateSelected } from './toolbar.js'
import { showToast } from './main.js'
import { PERMISSION_DENIED } from './security-text.js'
import {
  movePagesTo, gapForPage, applyPageMove, targetPages, selectPageWithModifiers, dragPagesFor,
  moveSelectedBy, moveSelectedToStart, moveSelectedToEnd, moveSelectedTo, describePages,
} from './page-order.js'

const TILE_SIZES = { small: 110, medium: 160, large: 230 }
const SIZE_KEY = 'organizerTileSize'

let open = false
let observer = null
let generation = 0
let tiles = [] // per index: { entry, item, canvas, state, visible, seq }
let canvasCache = new Map() // page id -> { key, canvas } so a reorder keeps rendered tiles
let dragIndices = null
let moveDialogPages = null

function tileSize() {
  const v = localStorage.getItem(SIZE_KEY)
  return TILE_SIZES[v] ? v : 'medium'
}

function el(id) {
  return document.getElementById(id)
}

export function initOrganizer() {
  const root = el('organizer')
  if (!root) return
  root.dataset.size = tileSize()
  const sizeSel = el('organizer-size')
  if (sizeSel) {
    sizeSel.value = tileSize()
    sizeSel.addEventListener('change', () => {
      localStorage.setItem(SIZE_KEY, sizeSel.value)
      root.dataset.size = tileSize()
      canvasCache.clear()
      renderOrganizer()
    })
  }
  root.querySelector('.organizer-bar').addEventListener('click', onActionClick)
  el('organizer-move-form').addEventListener('submit', (e) => {
    e.preventDefault()
    const where = el('organizer-move-where').value
    const n = Number(el('organizer-move-page').value)
    if (!Number.isFinite(n)) return
    moveSelectedTo(gapForPage(n, where, appState.pages.length))
    scrollToFocusedTile()
  })

  const grid = el('organizer-grid')
  grid.addEventListener('click', (e) => {
    const idx = tileIndex(e.target)
    if (idx !== null) selectPageWithModifiers(idx, e)
  })
  grid.addEventListener('dblclick', (e) => {
    const idx = tileIndex(e.target)
    if (idx === null) return
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([idx]) })
    dispatch({ type: 'SET_FOCUSED_PAGE', page: idx })
    closeOrganizer()
  })
  grid.addEventListener('dragstart', onDragStart)
  grid.addEventListener('dragover', onDragOver)
  grid.addEventListener('drop', onDrop)
  grid.addEventListener('dragend', onDragEnd)
  grid.addEventListener('dragleave', (e) => {
    if (!grid.contains(e.relatedTarget)) clearDropMarkers()
  })

  initMoveDialog()
}

export function isOrganizerOpen() {
  return open
}

export function toggleOrganizer() {
  if (open) closeOrganizer()
  else openOrganizer()
}

export function openOrganizer() {
  if (!appState.filePath || appState.pages.length === 0 || open) return
  open = true
  el('organizer').hidden = false
  document.querySelector('#toolbar [data-action="toggle-organizer"]')?.classList.add('active')
  renderOrganizer()
  requestAnimationFrame(() => scrollToFocusedTile())
}

export function closeOrganizer() {
  if (!open) return
  open = false
  el('organizer').hidden = true
  document.querySelector('#toolbar [data-action="toggle-organizer"]')?.classList.remove('active')
  if (observer) observer.disconnect()
  observer = null
  generation++
  tiles = []
  canvasCache.clear()
  el('organizer-grid').innerHTML = ''
}

function tileIndex(target) {
  const item = target.closest?.('.organizer-tile')
  return item ? Number(item.dataset.index) : null
}

function cacheKey(entry, size) {
  return `${entry.sourceId}:${entry.originalIndex}:${entry.rotation}:${size}`
}

function requestTileRender(tile, gen, size) {
  if (tile.state !== 'idle') return
  tile.state = 'queued'
  scheduleRender(
    RENDER_PRIORITY.THUMBNAIL,
    () => renderThumbCanvas(tile.entry, tile.canvas, size),
    () => gen === generation && tile.visible,
    () => -tile.seq,
  ).then((ran) => {
    if (gen !== generation) return
    if (ran) {
      tile.state = 'done'
      canvasCache.set(tile.entry.id, { key: cacheKey(tile.entry, size), canvas: tile.canvas })
      return
    }
    tile.state = 'idle'
    if (tile.visible) requestTileRender(tile, gen, size)
  }, (err) => {
    if (gen !== generation) return
    console.error('organizer tile render failed', err)
    tile.state = 'done'
  })
}

// Rebuilds the grid for the current pages. Canvases of pages that kept their
// source page and rotation are moved over, so a reorder does not re-render them.
export function renderOrganizer() {
  if (!open) return
  if (!appState.filePath || appState.pages.length === 0) {
    closeOrganizer()
    return
  }
  const grid = el('organizer-grid')
  const scrollTop = grid.scrollTop
  const gen = ++generation
  if (observer) observer.disconnect()
  const size = TILE_SIZES[tileSize()]
  const prevCache = canvasCache
  canvasCache = new Map()
  tiles = []
  let seq = 0

  observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const tile = tiles[Number(e.target.dataset.index)]
      if (!tile) continue
      tile.visible = e.isIntersecting
      if (!e.isIntersecting) continue
      tile.seq = ++seq
      requestTileRender(tile, gen, size)
    }
  }, { root: grid, rootMargin: '400px 0px' })

  const fragment = document.createDocumentFragment()
  appState.pages.forEach((entry, i) => {
    const item = document.createElement('div')
    item.className = 'organizer-tile'
    item.dataset.index = String(i)
    item.draggable = true
    item.style.width = size + 'px'

    const frame = document.createElement('div')
    frame.className = 'organizer-frame'
    frame.style.height = Math.round(size * 1.42) + 'px'
    const cached = prevCache.get(entry.id)
    let canvas
    let state = 'idle'
    if (cached && cached.key === cacheKey(entry, size)) {
      canvas = cached.canvas
      state = 'done'
      canvasCache.set(entry.id, cached)
    } else {
      canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = Math.round(size * (PAGE_SIZE_A4.height / PAGE_SIZE_A4.width))
    }
    frame.appendChild(canvas)
    item.appendChild(frame)

    const label = document.createElement('span')
    label.className = 'organizer-label'
    label.textContent = String(i + 1)
    item.appendChild(label)

    fragment.appendChild(item)
    tiles.push({ entry, item, canvas, state, visible: false, seq: 0 })
  })
  grid.innerHTML = ''
  grid.appendChild(fragment)
  grid.scrollTop = scrollTop
  for (const t of tiles) observer.observe(t.item)
  updateOrganizerSelection()
}

export function updateOrganizerSelection() {
  if (!open) return
  const sel = appState.selectedPages
  for (const t of tiles) {
    const i = Number(t.item.dataset.index)
    t.item.classList.toggle('selected', sel.has(i))
    t.item.classList.toggle('focused', i === appState.focusedPage)
  }
  const count = targetPages().length
  const status = el('organizer-status')
  if (status) {
    const total = appState.pages.length
    status.textContent = `${total} page${total === 1 ? '' : 's'} · ${sel.size} selected`
  }
  const pageInput = el('organizer-move-page')
  if (pageInput) {
    pageInput.max = String(appState.pages.length)
    if (!pageInput.value || Number(pageInput.value) > appState.pages.length) pageInput.value = String(appState.pages.length)
  }
  for (const btn of el('organizer').querySelectorAll('[data-org-action], #organizer-move-form button')) {
    if (btn.dataset.orgAction === 'done') continue
    btn.disabled = count === 0 || (btn.dataset.orgAction === 'delete' && appState.pages.length - count < 1)
  }
}

export function scrollToFocusedTile() {
  if (!open) return
  const tile = tiles[appState.focusedPage]
  tile?.item.scrollIntoView({ block: 'nearest' })
}

function onActionClick(e) {
  const btn = e.target.closest('[data-org-action]')
  if (!btn || btn.disabled) return
  switch (btn.dataset.orgAction) {
    case 'start': moveSelectedToStart(); break
    case 'earlier': moveSelectedBy(-1); break
    case 'later': moveSelectedBy(1); break
    case 'end': moveSelectedToEnd(); break
    case 'rotate-left': rotateSelected(-90); break
    case 'rotate-right': rotateSelected(90); break
    case 'delete': deleteSelectedPages(); break
    case 'done': closeOrganizer(); return
  }
  requestAnimationFrame(() => scrollToFocusedTile())
}

// ------------------------------------------------------------ drag and drop

function onDragStart(e) {
  const idx = tileIndex(e.target)
  if (idx === null) return
  if (!isAllowed('assemble')) {
    e.preventDefault()
    showToast(PERMISSION_DENIED.assemble, 4000)
    return
  }
  dragIndices = dragPagesFor(idx)
  if (dragIndices.length === 1 && !appState.selectedPages.has(idx)) {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([idx]) })
  }
  const carried = new Set(dragIndices)
  for (const t of tiles) t.item.classList.toggle('dragging', carried.has(Number(t.item.dataset.index)))
  e.dataTransfer.effectAllowed = 'move'
  try {
    e.dataTransfer.setData('text/plain', dragIndices.map((i) => i + 1).join(','))
  } catch {}
  if (dragIndices.length > 1) setDragBadge(e, dragIndices.length)
}

// The gap a pointer position drops into: before or after the tile under it,
// split at the tile's horizontal middle (the grid flows left to right).
function dropGap(e) {
  const item = e.target.closest?.('.organizer-tile')
  if (!item) return null
  const rect = item.getBoundingClientRect()
  const idx = Number(item.dataset.index)
  const before = e.clientX - rect.left < rect.width / 2
  return { item, before, gap: before ? idx : idx + 1 }
}

function onDragOver(e) {
  if (!dragIndices) return
  const hit = dropGap(e)
  if (!hit) return
  e.preventDefault()
  e.dataTransfer.dropEffect = 'move'
  for (const t of tiles) {
    if (t.item !== hit.item) t.item.classList.remove('drop-before', 'drop-after')
  }
  hit.item.classList.toggle('drop-before', hit.before)
  hit.item.classList.toggle('drop-after', !hit.before)
  autoScroll(e)
}

// Scroll the grid while dragging near its top or bottom edge.
function autoScroll(e) {
  const grid = el('organizer-grid')
  const rect = grid.getBoundingClientRect()
  const edge = 60
  if (e.clientY < rect.top + edge) grid.scrollTop -= 16
  else if (e.clientY > rect.bottom - edge) grid.scrollTop += 16
}

function onDrop(e) {
  const hit = dropGap(e)
  const moving = dragIndices
  clearDropMarkers()
  if (!hit || !moving) return
  e.preventDefault()
  applyPageMove(movePagesTo(appState.pages, moving, hit.gap), moving)
}

function onDragEnd() {
  dragIndices = null
  for (const t of tiles) t.item.classList.remove('dragging')
  clearDropMarkers()
}

function clearDropMarkers() {
  for (const t of tiles) t.item.classList.remove('drop-before', 'drop-after')
}

// --------------------------------------------------------- move pages dialog

function initMoveDialog() {
  const backdrop = el('move-pages-modal-backdrop')
  if (!backdrop) return
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop || e.target.closest('[data-action="close-move-pages"]')) closeMovePagesDialog()
  })
  el('move-pages-modal').addEventListener('submit', (e) => {
    e.preventDefault()
    const pages = moveDialogPages
    const n = Number(el('move-pages-number').value)
    if (!pages || !Number.isFinite(n)) return
    const where = el('move-pages-where').value
    let gap
    if (where === 'start') gap = 0
    else if (where === 'end') gap = appState.pages.length
    else gap = gapForPage(n, where, appState.pages.length)
    closeMovePagesDialog()
    applyPageMove(movePagesTo(appState.pages, pages, gap), pages)
  })
  el('move-pages-where').addEventListener('change', syncMoveNumber)
}

function syncMoveNumber() {
  const where = el('move-pages-where').value
  el('move-pages-number').disabled = where === 'start' || where === 'end'
}

export function openMovePagesDialog(indices = targetPages()) {
  if (indices.length === 0 || !appState.filePath) return
  if (!isAllowed('assemble')) {
    showToast(PERMISSION_DENIED.assemble, 4000)
    return
  }
  moveDialogPages = [...indices].sort((a, b) => a - b)
  el('move-pages-what').textContent = `Move ${describePages(moveDialogPages)} of ${appState.pages.length}`
  const input = el('move-pages-number')
  input.max = String(appState.pages.length)
  input.value = String(appState.pages.length)
  el('move-pages-where').value = 'after'
  syncMoveNumber()
  el('move-pages-modal-backdrop').hidden = false
  input.focus()
  input.select()
}

export function closeMovePagesDialog() {
  const b = el('move-pages-modal-backdrop')
  if (b) b.hidden = true
  moveDialogPages = null
}

export function isMovePagesDialogOpen() {
  const b = el('move-pages-modal-backdrop')
  return !!(b && !b.hidden)
}
