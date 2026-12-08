import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { installMocks } from './helpers/mocks.mjs'

installMocks()
const fb = await import('../src/feedback.js')

const form = (over = {}) => ({ type: 'bug', summary: ' Crash ', message: ' It crashed ', steps: '', email: '', ...over })
const appInfo = { version: '3.1.2' }
const environment = { platform: 'Windows', os: 'Windows NT 10.0 x64', locale: 'en-CA', webview: 'WebView2 131.0' }
const session = { open_modules: ['find bar'], active_screen: 'document', custom: { pages: '3' } }

describe('scrubText', () => {
  test('removes file paths, urls and emails', () => {
    assert.equal(fb.scrubText('failed to read C:\\Users\\jane\\Docs\\tax.pdf now'), 'failed to read <path> now')
    assert.equal(fb.scrubText('at file:///C:/Users/jane/app/main.js:10'), 'at <path>')
    assert.equal(fb.scrubText('open \\\\server\\share\\a.pdf'), 'open <path>')
    assert.equal(fb.scrubText('in /Users/jane/x.js and (/home/jane/y.js)'), 'in <path> and (<path>)')
    assert.equal(fb.scrubText('mail jane@example.com'), 'mail <email>')
  })
  test('keeps ordinary messages and caps length', () => {
    assert.equal(fb.scrubText('TypeError: x is undefined'), 'TypeError: x is undefined')
    assert.equal(fb.scrubText('a'.repeat(900)).length, 500)
  })
})

describe('error log', () => {
  beforeEach(() => fb.clearRecentErrors())
  test('records scrubbed errors with a time', () => {
    fb.recordError(new TypeError('bad C:\\secret\\file.pdf'), new Date('2026-12-08T10:00:00Z'))
    assert.deepEqual(fb.getRecentErrors(), [{ at: '2026-12-08T10:00:00.000Z', text: 'TypeError: bad <path>' }])
    assert.equal(fb.formatErrors(), '2026-12-08T10:00:00.000Z  TypeError: bad <path>')
  })
  test('keeps only the newest 50 and ignores empty messages', () => {
    for (let i = 0; i < 60; i++) fb.recordError(`e${i}`)
    fb.recordError('')
    assert.equal(fb.getRecentErrors().length, 50)
    assert.equal(fb.getRecentErrors()[0].text, 'e10')
  })
  test('installErrorCapture listens for errors and rejected promises', () => {
    const handlers = {}
    fb.installErrorCapture({ addEventListener: (name, fn) => (handlers[name] = fn) })
    handlers.error({ error: new Error('boom') })
    handlers.unhandledrejection({ reason: 'nope' })
    assert.deepEqual(fb.getRecentErrors().map((e) => e.text), ['Error: boom', 'nope'])
  })
})

describe('describeSession', () => {
  const state = { filePath: 'C:\\Users\\jane\\secret.pdf', pages: [1, 2, 3], sources: { primary: {}, s2: {} }, zoom: null, signatures: [1], annotations: [], formFields: {}, dirty: true }
  test('reports counts and open panels, never the file path', () => {
    const s = fb.describeSession(state, (id) => id === 'find-bar', 'dark')
    assert.deepEqual(s.open_modules, ['find bar'])
    assert.equal(s.active_screen, 'document')
    assert.deepEqual(s.custom, { pages: '3', inserted_pdfs: '2', zoom: 'fit to width', signatures: '1', annotations: '0', form_fields: '0', unsaved_changes: 'yes', theme: 'dark' })
    assert.ok(!JSON.stringify(s).includes('secret'))
  })
  test('no document open', () => {
    assert.equal(fb.describeSession({ ...state, filePath: null, zoom: 150 }).active_screen, 'no document open')
  })
})

describe('describeEnvironment', () => {
  test('reads Windows and WebView2 from the user agent', () => {
    const e = fb.describeEnvironment({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.51', language: 'en-CA' })
    assert.deepEqual(e, { platform: 'Windows', os: 'Windows NT 10.0 x64', locale: 'en-CA', webview: 'WebView2 131.0.2903.51' })
  })
})

describe('validation', () => {
  test('a message is required and the email must look like one', () => {
    assert.ok(fb.validateForm(form({ message: '   ' })))
    assert.ok(fb.validateForm(form({ email: 'nope' })))
    assert.equal(fb.validateForm(form({ email: 'a@b.co' })), null)
    assert.equal(fb.validateForm(form()), null)
  })
  test('screenshots: type, size and count', () => {
    const img = (type, size, name = 'a.png') => ({ type, size, name })
    assert.equal(fb.checkScreenshots([img('image/png', 100)]), null)
    assert.match(fb.checkScreenshots([img('image/gif', 100, 'a.gif')]), /a\.gif/)
    assert.match(fb.checkScreenshots([img('image/png', 5_000_001)]), /larger/)
    assert.match(fb.checkScreenshots(Array(6).fill(img('image/png', 1))), /at most 5/)
    assert.match(fb.checkScreenshots(Array(4).fill(img('image/png', 4_000_000))), /too large/)
  })
})

describe('buildPayload', () => {
  test('product, version, trimmed text and client', () => {
    const p = fb.buildPayload(form(), appInfo, { includeSystem: false })
    assert.deepEqual(p, { product: 'Basic PDF', version: '3.1.2', client: 'native', type: 'bug', summary: 'Crash', message: 'It crashed', steps: '' })
  })
  test('system details only when asked', () => {
    const p = fb.buildPayload(form({ email: ' a@b.co ' }), appInfo, { includeSystem: true, session, environment })
    assert.equal(p.contact_email, 'a@b.co')
    assert.deepEqual(p.open_modules, ['find bar'])
    assert.deepEqual(p.custom, { pages: '3', webview: 'WebView2 131.0' })
    assert.equal(p.os, 'Windows NT 10.0 x64')
  })
})

describe('buildRequest', () => {
  test('makes a multipart body with the payload, screenshots and error log', async () => {
    const shot = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
    const { contentType, body } = await fb.buildRequest({ product: 'Basic PDF' }, [shot], 'line one')
    assert.match(contentType, /^multipart\/form-data; boundary=/)
    const text = Buffer.from(body).toString('latin1')
    assert.match(text, /name="payload"/)
    assert.match(text, /name="screenshot\[\]"; filename="shot\.png"/)
    assert.match(text, /name="logs\[\]"; filename="basic-pdf-errors\.log"/)
    assert.match(text, /line one/)
  })
  test('no log part without an error log', async () => {
    const { body } = await fb.buildRequest({ product: 'Basic PDF' }, [], '')
    assert.ok(!Buffer.from(body).toString('latin1').includes('logs[]'))
  })
})
