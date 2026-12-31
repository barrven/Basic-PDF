import { test, beforeEach, describe } from 'node:test'
import assert from 'node:assert/strict'
import { appState, dispatch, PRIMARY_SOURCE_ID } from '../src/state.js'
import {
  movePagesTo, movePagesBy, gapForPage, describePages, applyPageMove, moveSelectedTo,
  moveSelectedBy, moveSelectedToStart, moveSelectedToEnd, dragPagesFor, targetPages,
} from '../src/page-order.js'

function entries(n) {
  return Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, sourceId: PRIMARY_SOURCE_ID, originalIndex: i, rotation: 0 }))
}

function open(n = 5) {
  dispatch({ type: 'CLOSE_FILE' })
  dispatch({ type: 'OPEN_FILE', path: 'C:\\x.pdf', bytes: new Uint8Array(1), pages: entries(n) })
}

const ids = (pages) => pages.map((p) => p.id.slice(1)).join(',')

beforeEach(() => open(5))

describe('movePagesTo', () => {
  const pages = entries(5)
  test('moves a selected block after the last page (1,2,3 after 5 → 4,5,1,2,3)', () => {
    assert.equal(ids(movePagesTo(pages, [0, 1, 2], 5)), '4,5,1,2,3')
  })
  test('moves pages to the start', () => {
    assert.equal(ids(movePagesTo(pages, [3, 4], 0)), '4,5,1,2,3')
  })
  test('keeps document order for scattered pages, whatever order they were given in', () => {
    assert.equal(ids(movePagesTo(pages, [4, 0, 2], 2)), '2,1,3,5,4')
  })
  test('a drop in the middle of the selection gathers it there', () => {
    assert.equal(ids(movePagesTo(pages, [0, 2], 2)), '2,1,3,4,5')
  })
  test('returns null when nothing would change', () => {
    assert.equal(movePagesTo(pages, [1, 2], 1), null)
    assert.equal(movePagesTo(pages, [1, 2], 3), null)
    assert.equal(movePagesTo(pages, [], 3), null)
    assert.equal(movePagesTo(pages, [9], 0), null)
  })
  test('clamps the gap', () => {
    assert.equal(ids(movePagesTo(pages, [0], 99)), '2,3,4,5,1')
    assert.equal(ids(movePagesTo(pages, [4], -3)), '5,1,2,3,4')
  })
})

describe('movePagesBy', () => {
  const pages = entries(5)
  test('moves one page earlier or later', () => {
    assert.equal(ids(movePagesBy(pages, [2], -1)), '1,3,2,4,5')
    assert.equal(ids(movePagesBy(pages, [2], 1)), '1,2,4,3,5')
  })
  test('moves a block as one', () => {
    assert.equal(ids(movePagesBy(pages, [1, 2], 1)), '1,4,2,3,5')
    assert.equal(ids(movePagesBy(pages, [1, 2], -1)), '2,3,1,4,5')
  })
  test('a run at the edge stays and the rest still moves', () => {
    assert.equal(ids(movePagesBy(pages, [0, 3], -1)), '1,2,4,3,5')
    assert.equal(movePagesBy(pages, [0, 1], -1), null)
    assert.equal(movePagesBy(pages, [4], 1), null)
  })
})

describe('gapForPage and describePages', () => {
  test('before / after a 1-based page number, clamped', () => {
    assert.equal(gapForPage(1, 'before', 5), 0)
    assert.equal(gapForPage(5, 'after', 5), 5)
    assert.equal(gapForPage(3, 'after', 5), 3)
    assert.equal(gapForPage(40, 'before', 5), 4)
    assert.equal(gapForPage(0, 'after', 5), 1)
  })
  test('names pages and runs', () => {
    assert.equal(describePages([3]), 'page 4')
    assert.equal(describePages([0, 1, 2, 6]), 'pages 1–3, 7')
    assert.equal(describePages([1, 3]), 'pages 2, 4')
  })
})

describe('applying a move to the document', () => {
  test('moves the selection, keeps it selected and focuses its first page', () => {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([0, 1, 2]) })
    assert.equal(moveSelectedTo(5), true)
    assert.equal(ids(appState.pages), '4,5,1,2,3')
    assert.deepEqual([...appState.selectedPages].sort(), [2, 3, 4])
    assert.equal(appState.focusedPage, 2)
    assert.equal(appState.dirty, true)
  })
  test('is one undo step', () => {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([0, 1, 2]) })
    moveSelectedTo(5)
    dispatch({ type: 'UNDO' })
    assert.equal(ids(appState.pages), '1,2,3,4,5')
  })
  test('stamps and annotations follow their pages', () => {
    dispatch({ type: 'ADD_SIGNATURE', signature: { id: 's', pageIndex: 0, x: 1, y: 1, width: 10, height: 10, opacity: 1, dataUrl: 'data:' } })
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([0]) })
    moveSelectedToEnd()
    assert.equal(ids(appState.pages), '2,3,4,5,1')
    assert.equal(appState.signatures[0].pageIndex, 4)
  })
  test('start / end and step moves', () => {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([3, 4]) })
    moveSelectedToStart()
    assert.equal(ids(appState.pages), '4,5,1,2,3')
    moveSelectedBy(1)
    assert.equal(ids(appState.pages), '1,4,5,2,3')
    assert.deepEqual([...appState.selectedPages].sort(), [1, 2])
  })
  test('with no selection it moves the focused page', () => {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set() })
    dispatch({ type: 'SET_FOCUSED_PAGE', page: 1 })
    assert.deepEqual(targetPages(), [1])
    moveSelectedBy(1)
    assert.equal(ids(appState.pages), '1,3,2,4,5')
  })
  test('a move that changes nothing records nothing', () => {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([0]) })
    assert.equal(moveSelectedToStart(), false)
    assert.equal(appState.history.past.length, 0)
    assert.equal(appState.dirty, false)
  })
  test('a document that forbids assembly refuses the move', () => {
    appState.permissions = { assemble: false }
    try {
      assert.equal(applyPageMove(movePagesTo(appState.pages, [0], 5), [0]), false)
      assert.equal(ids(appState.pages), '1,2,3,4,5')
    } finally {
      appState.permissions = null
    }
  })
})

describe('dragPagesFor', () => {
  test('a drag from a selected page carries the whole selection, in order', () => {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([2, 0, 1]) })
    assert.deepEqual(dragPagesFor(1), [0, 1, 2])
  })
  test('a drag from an unselected page carries only that page', () => {
    dispatch({ type: 'SET_SELECTED_PAGES', pages: new Set([0, 1]) })
    assert.deepEqual(dragPagesFor(3), [3])
  })
})
