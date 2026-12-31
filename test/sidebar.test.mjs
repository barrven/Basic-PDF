// Collapsing the sidebar (src/sidebar.js), against a minimal stand-in DOM.
// Layout, thumbnails and the preview re-fit itself are checked by hand.
import { test, beforeEach, describe } from 'node:test'
import assert from 'node:assert/strict'
import { installMocks } from './helpers/mocks.mjs'

function fakeElement() {
  const classes = new Set()
  const attrs = {}
  return {
    hidden: false,
    style: {},
    title: '',
    attrs,
    addEventListener() {},
    setAttribute: (k, v) => { attrs[k] = v },
    getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, width: 0 }),
    classList: {
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
  }
}

let els, button, stored, events

installMocks()
globalThis.document = {
  getElementById: (id) => els[id] ?? null,
  querySelector: (sel) => (sel.includes('toggle-sidebar') ? button : null),
  addEventListener() {},
}
globalThis.localStorage = {
  getItem: (k) => stored[k] ?? null,
  setItem: (k, v) => { stored[k] = String(v) },
}
globalThis.window = { dispatchEvent: (e) => events.push(e.type), addEventListener() {} }

const { initSidebar, toggleSidebar, setSidebarCollapsed, isSidebarCollapsed } = await import('../src/sidebar.js')

function boot(saved = {}) {
  els = { sidebar: fakeElement(), 'resize-handle': fakeElement(), 'thumbnail-list': fakeElement() }
  button = fakeElement()
  stored = { ...saved }
  events = []
  initSidebar()
}

beforeEach(() => boot())

describe('collapsing the sidebar', () => {
  test('starts expanded when nothing was saved', () => {
    assert.equal(isSidebarCollapsed(), false)
    assert.equal(els.sidebar.hidden, false)
    assert.equal(button.classList.contains('active'), true)
    assert.equal(button.attrs['aria-expanded'], 'true')
  })

  test('hides the sidebar and its resize handle, then brings both back', () => {
    toggleSidebar()
    assert.equal(els.sidebar.hidden, true)
    assert.equal(els['resize-handle'].hidden, true)
    assert.equal(button.attrs['aria-expanded'], 'false')
    assert.match(button.title, /^Show/)
    toggleSidebar()
    assert.equal(els.sidebar.hidden, false)
    assert.equal(els['resize-handle'].hidden, false)
    assert.match(button.title, /^Hide/)
  })

  test('remembers the choice and keeps the saved width', () => {
    boot({ sidebarWidth: '300' })
    toggleSidebar()
    boot(stored)
    assert.equal(els.sidebar.hidden, true)
    toggleSidebar()
    assert.equal(els.sidebar.hidden, false)
    assert.equal(els.sidebar.style.width, '300px')
  })

  test('asks the preview to re-fit once per change', () => {
    setSidebarCollapsed(true)
    setSidebarCollapsed(true)
    assert.deepEqual(events, ['sidebar-resized'])
  })
})
