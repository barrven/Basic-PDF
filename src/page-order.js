// Moving several pages at once: by drag and drop (sidebar, organizer), by the
// move buttons and the Move Pages dialog, and by Alt+arrow keys. The pure
// helpers return the new page list (or null when nothing would change);
// applyPageMove() dispatches it and selects the moved pages.
import { appState, dispatch } from './state.js'

function sortedUnique(indices, length) {
  return [...new Set(indices)]
    .filter((i) => Number.isInteger(i) && i >= 0 && i < length)
    .sort((a, b) => a - b)
}

function sameOrder(a, b) {
  return a.length === b.length && a.every((p, i) => p === b[i])
}

// Moves the pages at `indices` (kept in document order) into the gap before
// `insertAt`, where gaps are counted in the current list (0 = before the first
// page, pages.length = after the last). Pages 1-5, move 1,2,3 to gap 5 → 4,5,1,2,3.
export function movePagesTo(pages, indices, insertAt) {
  const sel = sortedUnique(indices, pages.length)
  if (sel.length === 0) return null
  const gap = Math.min(Math.max(0, Math.trunc(insertAt)), pages.length)
  const chosen = new Set(sel)
  const moving = sel.map((i) => pages[i])
  const rest = pages.filter((_, i) => !chosen.has(i))
  const at = gap - sel.filter((i) => i < gap).length
  const next = [...rest.slice(0, at), ...moving, ...rest.slice(at)]
  return sameOrder(next, pages) ? null : next
}

// Moves each selected page one step earlier (delta -1) or later (+1), past the
// nearest page that is not selected. A selected run already at the edge stays.
export function movePagesBy(pages, indices, delta) {
  const chosen = new Set(sortedUnique(indices, pages.length))
  if (chosen.size === 0 || (delta !== -1 && delta !== 1)) return null
  const next = [...pages]
  const flags = pages.map((_, i) => chosen.has(i))
  const order = delta < 0 ? [...next.keys()] : [...next.keys()].reverse()
  for (const i of order) {
    const j = i + delta
    if (!flags[i] || j < 0 || j >= next.length || flags[j]) continue
    ;[next[i], next[j]] = [next[j], next[i]]
    ;[flags[i], flags[j]] = [flags[j], flags[i]]
  }
  return sameOrder(next, pages) ? null : next
}

// The gap for "before / after page N" (N is 1-based, as the user sees it).
export function gapForPage(pageNumber, where, length) {
  const n = Math.min(Math.max(1, Math.trunc(pageNumber)), Math.max(1, length))
  return where === 'before' ? n - 1 : n
}

// The pages a page operation should act on: the selection, else the focused page.
export function targetPages() {
  if (appState.selectedPages.size > 0) return [...appState.selectedPages].sort((a, b) => a - b)
  if (appState.pages.length === 0) return []
  return [appState.focusedPage]
}

// Dispatches a reordered page list and selects the pages that moved.
export function applyPageMove(newPages, movedIndices) {
  if (!newPages) return false
  const movedIds = new Set(movedIndices.map((i) => appState.pages[i]?.id).filter(Boolean))
  const before = appState.pages
  dispatch({ type: 'SET_PAGE_ORDER', pages: newPages })
  if (appState.pages === before) return false // refused (permissions)
  const at = []
  appState.pages.forEach((p, i) => { if (movedIds.has(p.id)) at.push(i) })
  if (at.length) {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set(at) })
    dispatch({ type: 'SET_FOCUSED_PAGE', page: at[0] })
  }
  return true
}

export function moveSelectedTo(insertAt, indices = targetPages()) {
  return applyPageMove(movePagesTo(appState.pages, indices, insertAt), indices)
}

export function moveSelectedBy(delta, indices = targetPages()) {
  return applyPageMove(movePagesBy(appState.pages, indices, delta), indices)
}

export function moveSelectedToStart(indices = targetPages()) {
  return moveSelectedTo(0, indices)
}

export function moveSelectedToEnd(indices = targetPages()) {
  return moveSelectedTo(appState.pages.length, indices)
}

// Click on a page tile (sidebar or organizer): plain, Ctrl/Cmd (toggle) or Shift (range from the focused page).
export function selectPageWithModifiers(idx, e) {
  if (e.shiftKey) {
    const start = Math.min(appState.focusedPage, idx)
    const end = Math.max(appState.focusedPage, idx)
    const next = new Set()
    for (let i = start; i <= end; i++) next.add(i)
    dispatch({ type: 'SET_SELECTED_PAGES', pages: next })
    dispatch({ type: 'SET_FOCUSED_PAGE', page: idx })
  } else if (e.ctrlKey || e.metaKey) {
    const next = new Set(appState.selectedPages)
    if (next.has(idx)) next.delete(idx)
    else next.add(idx)
    dispatch({ type: 'SET_SELECTED_PAGES', pages: next })
  } else {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([idx]) })
    dispatch({ type: 'SET_FOCUSED_PAGE', page: idx })
  }
}

// Which pages a drag that starts on page `idx` carries: the whole selection
// when the page is part of it, otherwise just that page.
export function dragPagesFor(idx) {
  if (appState.selectedPages.has(idx)) return [...appState.selectedPages].sort((a, b) => a - b)
  return [idx]
}

// "page 4", "pages 1–3, 7": the pages a move applies to, as the user numbers them.
export function describePages(indices) {
  const nums = indices.map((i) => i + 1)
  if (nums.length === 1) return `page ${nums[0]}`
  const runs = []
  let start = nums[0]
  let prev = nums[0]
  for (const n of [...nums.slice(1), null]) {
    if (n === prev + 1) {
      prev = n
      continue
    }
    runs.push(start === prev ? String(start) : `${start}–${prev}`)
    start = prev = n
  }
  return `pages ${runs.join(', ')}`
}
