import { appState, dispatch, createPageEntry, normalizeRotation } from './state.js'
import { getPage, drawBlankPlaceholder, PAGE_SIZE_A4, visualPageSize, scheduleRender, RENDER_PRIORITY } from './renderer.js'
import { movePagesTo, applyPageMove, selectPageWithModifiers, dragPagesFor, moveSelectedToStart, moveSelectedToEnd } from './page-order.js'
import { openMovePagesDialog } from './organizer.js'

const SIDEBAR_MIN = 160
const SIDEBAR_MAX = 360
const SIDEBAR_DEFAULT = 220
const COLLAPSED_KEY = 'sidebarCollapsed'

let dragIndices = null // pages carried by the current drag, in document order
let rightClickIndex = null
let collapsed = false
let thumbsBuiltCollapsed = false // tile size could not be measured; rebuild on expand

export function initSidebar() {
  const sidebar = document.getElementById('sidebar')
  const handle = document.getElementById('resize-handle')

  // Restore width.
  const saved = parseInt(localStorage.getItem('sidebarWidth') || '', 10)
  const width = Number.isFinite(saved) ? Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, saved)) : SIDEBAR_DEFAULT
  sidebar.style.width = width + 'px'

  initResize(handle, sidebar)
  collapsed = localStorage.getItem(COLLAPSED_KEY) === '1'
  applyCollapsed()

  const list = document.getElementById('thumbnail-list')
  list.addEventListener('click', onThumbClick)
  list.addEventListener('dragstart', onDragStart)
  list.addEventListener('dragover', onDragOver)
  list.addEventListener('dragleave', onDragLeave)
  list.addEventListener('drop', onDrop)
  list.addEventListener('dragend', onDragEnd)
  list.addEventListener('contextmenu', onContextMenu)
}

export function isSidebarCollapsed() {
  return collapsed
}

export function setSidebarCollapsed(next) {
  if (next === collapsed) return
  collapsed = next
  localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0')
  applyCollapsed()
  if (!collapsed) {
    if (thumbsBuiltCollapsed) renderThumbnails().catch((e) => console.error(e))
    scrollFocusedIntoView()
  }
  window.dispatchEvent(new CustomEvent('sidebar-resized'))
}

export function toggleSidebar() {
  setSidebarCollapsed(!collapsed)
}

function applyCollapsed() {
  document.getElementById('sidebar').hidden = collapsed
  document.getElementById('resize-handle').hidden = collapsed
  const btn = document.querySelector('#toolbar [data-action="toggle-sidebar"]')
  if (!btn) return
  btn.classList.toggle('active', !collapsed)
  btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
  btn.title = (collapsed ? 'Show' : 'Hide') + ' the sidebar (Ctrl+B)'
}

function initResize(handle, sidebar) {
  let dragging = false
  handle.addEventListener('pointerdown', (e) => {
    dragging = true
    handle.classList.add('dragging')
    handle.setPointerCapture(e.pointerId)
  })
  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return
    const rect = sidebar.getBoundingClientRect()
    let w = e.clientX - rect.left
    w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w))
    sidebar.style.width = w + 'px'
  })
  handle.addEventListener('pointerup', (e) => {
    if (!dragging) return
    dragging = false
    handle.classList.remove('dragging')
    handle.releasePointerCapture(e.pointerId)
    localStorage.setItem('sidebarWidth', String(sidebar.getBoundingClientRect().width | 0))
    // Notify preview to re-fit if applicable.
    window.dispatchEvent(new CustomEvent('sidebar-resized'))
  })
}

// Thumbnails are rasterized only when they scroll near the sidebar viewport,
// and through the shared render queue at a lower priority than preview pages.
let thumbObserver = null
let thumbGeneration = 0
let thumbJobs = [] // per index: { entry, canvas, item, canvasMax, state: 'idle' | 'queued' | 'done', visible }

function renderThumbError(job) {
  const errEl = document.createElement('div')
  errEl.className = 'render-error'
  errEl.textContent = 'Page could not be rendered'
  errEl.style.width = job.canvasMax + 'px'
  errEl.style.height = '80px'
  job.canvas.replaceWith(errEl)
}

function requestThumbRender(job, generation) {
  if (job.state !== 'idle') return
  job.state = 'queued'
  scheduleRender(
    RENDER_PRIORITY.THUMBNAIL,
    () => renderThumbCanvas(job.entry, job.canvas, job.canvasMax),
    () => generation === thumbGeneration && job.visible,
    () => -job.seq,
  ).then((ran) => {
    if (generation !== thumbGeneration) return
    if (ran) {
      job.state = 'done'
      return
    }
    job.state = 'idle'
    if (job.visible) requestThumbRender(job, generation)
  }, (err) => {
    if (generation !== thumbGeneration) return
    console.error('thumbnail render failed', err)
    job.state = 'done'
    renderThumbError(job)
  })
}

export async function renderThumbnails() {
  const list = document.getElementById('thumbnail-list')
  const sidebar = document.getElementById('sidebar')
  const generation = ++thumbGeneration
  if (thumbObserver) thumbObserver.disconnect()
  list.innerHTML = ''
  thumbJobs = []
  thumbsBuiltCollapsed = collapsed
  const canvasMax = Math.max(40, sidebar.clientWidth - 16 - 8)
  let seq = 0

  thumbObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const job = thumbJobs[Number(e.target.dataset.index)]
      if (!job) continue
      job.visible = e.isIntersecting
      if (!e.isIntersecting) continue
      job.seq = ++seq
      requestThumbRender(job, generation)
    }
  }, { root: sidebar, rootMargin: '600px 0px' })

  const fragment = document.createDocumentFragment()
  for (let i = 0; i < appState.pages.length; i++) {
    const entry = appState.pages[i]
    const item = document.createElement('div')
    item.className = 'thumbnail-item'
    item.dataset.index = String(i)
    item.draggable = true

    // Placeholder at a typical page shape until the real page is rendered,
    // so the list has its full height and the scrollbar is stable.
    const canvas = document.createElement('canvas')
    canvas.width = canvasMax
    canvas.height = Math.round(canvasMax * (PAGE_SIZE_A4.height / PAGE_SIZE_A4.width))
    item.appendChild(canvas)

    const label = document.createElement('span')
    label.className = 'thumb-label'
    label.textContent = String(i + 1)
    item.appendChild(label)

    fragment.appendChild(item)
    thumbJobs.push({ entry, canvas, item, canvasMax, state: 'idle', visible: false, seq: 0 })
  }
  list.appendChild(fragment)
  for (const job of thumbJobs) thumbObserver.observe(job.item)
  updateSelectionStyles()
}

export async function renderThumbCanvas(entry, canvas, canvasMax) {
  if (entry.originalIndex === -1) {
    const size = visualPageSize(PAGE_SIZE_A4.width, PAGE_SIZE_A4.height, entry.rotation)
    const scale = canvasMax / size.width
    drawBlankPlaceholder(canvas, size.width * scale, size.height * scale)
    return
  }
  const page = await getPage(entry.sourceId, entry.originalIndex)
  const baseViewport = page.getViewport({ scale: 1, rotation: entry.rotation })
  const scale = canvasMax / baseViewport.width
  const viewport = page.getViewport({ scale, rotation: entry.rotation })
  // Render off-screen so the placeholder is swapped in one step.
  const offscreen = document.createElement('canvas')
  offscreen.width = Math.floor(viewport.width)
  offscreen.height = Math.floor(viewport.height)
  await page.render({ canvasContext: offscreen.getContext('2d'), viewport }).promise
  canvas.width = offscreen.width
  canvas.height = offscreen.height
  canvas.getContext('2d').drawImage(offscreen, 0, 0)
}

export function updateSelectionStyles() {
  const items = document.querySelectorAll('#thumbnail-list .thumbnail-item')
  items.forEach((el) => {
    const idx = Number(el.dataset.index)
    if (appState.selectedPages.has(idx)) {
      el.classList.add('selected')
    } else {
      el.classList.remove('selected')
    }
  })
}

function getItemIndex(target) {
  const item = target.closest('.thumbnail-item')
  if (!item) return null
  return Number(item.dataset.index)
}

function onThumbClick(e) {
  const idx = getItemIndex(e.target)
  if (idx === null) return
  selectPageWithModifiers(idx, e)
}

function onDragStart(e) {
  const idx = getItemIndex(e.target)
  if (idx === null) return
  dragIndices = dragPagesFor(idx)
  if (dragIndices.length === 1 && !appState.selectedPages.has(idx)) {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([idx]) })
  }
  markDragging(true)
  e.dataTransfer.effectAllowed = 'move'
  // Required to allow drop in some browsers.
  try {
    e.dataTransfer.setData('text/plain', dragIndices.map((i) => i + 1).join(','))
  } catch {}
  if (dragIndices.length > 1) setDragBadge(e, dragIndices.length)
}

// A small "3 pages" badge under the cursor instead of the one thumbnail's image.
export function setDragBadge(e, count) {
  const badge = document.createElement('div')
  badge.className = 'page-drag-badge'
  badge.textContent = `${count} pages`
  document.body.appendChild(badge)
  try {
    e.dataTransfer.setDragImage(badge, -8, -8)
  } catch {}
  setTimeout(() => badge.remove(), 0)
}

function markDragging(on) {
  const set = new Set(on ? dragIndices : [])
  document.querySelectorAll('#thumbnail-list .thumbnail-item').forEach((el) => {
    el.classList.toggle('dragging', set.has(Number(el.dataset.index)))
  })
}

function onDragOver(e) {
  const item = e.target.closest('.thumbnail-item')
  if (!item) return
  e.preventDefault()
  e.dataTransfer.dropEffect = 'move'
  const rect = item.getBoundingClientRect()
  const before = e.clientY - rect.top < rect.height / 2
  document.querySelectorAll('#thumbnail-list .thumbnail-item').forEach((el) => {
    if (el !== item) {
      el.classList.remove('drop-above', 'drop-below')
    }
  })
  item.classList.toggle('drop-above', before)
  item.classList.toggle('drop-below', !before)
}

function onDragLeave(e) {
  const item = e.target.closest('.thumbnail-item')
  if (!item) return
  if (!item.contains(e.relatedTarget)) {
    item.classList.remove('drop-above', 'drop-below')
  }
}

function onDrop(e) {
  const item = e.target.closest('.thumbnail-item')
  if (!item) return
  e.preventDefault()
  const targetIdx = Number(item.dataset.index)
  const rect = item.getBoundingClientRect()
  const before = e.clientY - rect.top < rect.height / 2
  const insertAt = before ? targetIdx : targetIdx + 1
  const moving = dragIndices
  clearDropMarkers()
  if (!moving) return
  applyPageMove(movePagesTo(appState.pages, moving, insertAt), moving)
}

function onDragEnd() {
  markDragging(false)
  dragIndices = null
  clearDropMarkers()
}

function clearDropMarkers() {
  document.querySelectorAll('#thumbnail-list .thumbnail-item').forEach((el) => {
    el.classList.remove('drop-above', 'drop-below')
  })
}

async function onContextMenu(e) {
  const idx = getItemIndex(e.target)
  if (idx === null) return
  e.preventDefault()
  rightClickIndex = idx
  const choice = await window.nativeAPI.showContextMenu([
    'Delete page',
    'Rotate left',
    'Rotate right',
    'Duplicate page',
    'Insert blank page after',
    'Move to start',
    'Move to end',
    'Move to page…',
  ])
  if (!choice) return
  applyContextChoice(choice, rightClickIndex)
}

function applyContextChoice(choice, idx) {
  if (choice.startsWith('Move to')) {
    // Moves act on the selection when the clicked page is part of it.
    const pages = dragPagesFor(idx)
    if (choice === 'Move to start') moveSelectedToStart(pages)
    else if (choice === 'Move to end') moveSelectedToEnd(pages)
    else {
      if (!appState.selectedPages.has(idx)) dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([idx]) })
      openMovePagesDialog(pages)
    }
    return
  }
  switch (choice) {
    case 'Delete page': {
      if (appState.pages.length <= 1) return
      const newPages = appState.pages.filter((_, i) => i !== idx)
      dispatch({ type: 'SET_PAGE_ORDER', pages: newPages })
      break
    }
    case 'Rotate left': {
      const newPages = appState.pages.map((p, i) =>
        i === idx ? { ...p, rotation: normalizeRotation(p.rotation - 90) } : p
      )
      dispatch({ type: 'SET_PAGE_ORDER', pages: newPages })
      break
    }
    case 'Rotate right': {
      const newPages = appState.pages.map((p, i) =>
        i === idx ? { ...p, rotation: normalizeRotation(p.rotation + 90) } : p
      )
      dispatch({ type: 'SET_PAGE_ORDER', pages: newPages })
      break
    }
    case 'Duplicate page': {
      const src = appState.pages[idx]
      const newPages = [...appState.pages]
      newPages.splice(idx + 1, 0, createPageEntry({
        sourceId: src.sourceId,
        originalIndex: src.originalIndex,
        rotation: src.rotation,
        width: src.width,
        height: src.height,
      }))
      dispatch({ type: 'SET_PAGE_ORDER', pages: newPages })
      dispatch({ type: 'SET_FOCUSED_PAGE', page: idx + 1 })
      break
    }
    case 'Insert blank page after': {
      const newPages = [...appState.pages]
      newPages.splice(idx + 1, 0, createPageEntry({ sourceId: null, originalIndex: -1, rotation: 0, ...PAGE_SIZE_A4 }))
      dispatch({ type: 'SET_PAGE_ORDER', pages: newPages })
      dispatch({ type: 'SET_FOCUSED_PAGE', page: idx + 1 })
      break
    }
  }
}

export function scrollFocusedIntoView() {
  if (collapsed) return
  if (document.getElementById('thumbnail-list')?.hidden) return // outline view is showing
  const el = document.querySelector(
    `#thumbnail-list .thumbnail-item[data-index="${appState.focusedPage}"]`
  )
  const sidebar = document.getElementById('sidebar')
  if (!el || !sidebar) return
  const sRect = sidebar.getBoundingClientRect()
  const eRect = el.getBoundingClientRect()
  // The tab strip is sticky, so the visible area starts below it.
  const topEdge = sRect.top + (document.getElementById('sidebar-tabs')?.offsetHeight || 0)
  if (eRect.top >= topEdge && eRect.bottom <= sRect.bottom) return
  let delta = 0
  if (eRect.top < topEdge) delta = eRect.top - topEdge
  else if (eRect.bottom > sRect.bottom) delta = eRect.bottom - sRect.bottom
  sidebar.scrollTop += delta
  document.documentElement.scrollTop = 0
  document.body.scrollTop = 0
}
