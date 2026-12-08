// Help → Send Feedback. The shell posts the form to barrven.com and holds the
// app key (see src-tauri/src/feedback.rs); nothing is sent until Send is pressed,
// and the dialog shows what will go along with the message.
import { appState } from './state.js'

const PRODUCT = 'Basic PDF'
const MAX_ERRORS = 50
const MAX_ERROR_CHARS = 500
export const MAX_SCREENSHOTS = 5
export const MAX_SCREENSHOT_BYTES = 5_000_000
// The shell forwards at most 20 MB; leave room for the text fields.
export const MAX_ATTACHMENT_BYTES = 15_000_000
export const SCREENSHOT_TYPES = ['image/png', 'image/jpeg', 'image/webp']

// ─────────── Recent errors (kept in memory only) ───────────

const errors = []

/** Removes anything that could identify the user or the files they work on. */
export function scrubText(text) {
  return String(text)
    .replace(/file:\/\/\/?[^\s'")]+/gi, '<path>')
    .replace(/[A-Za-z]:[\\/][^\s'"<>|)]*/g, '<path>')
    .replace(/\\\\[^\s'"<>|)]+/g, '<path>')
    .replace(/(^|[\s'"(=])\/(?:Users|home)\/[^\s'")]+/g, '$1<path>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .slice(0, MAX_ERROR_CHARS)
}

export function recordError(message, now = new Date()) {
  const text = scrubText(message instanceof Error ? `${message.name}: ${message.message}` : message)
  if (!text) return
  errors.push({ at: now.toISOString(), text })
  if (errors.length > MAX_ERRORS) errors.shift()
}

export function getRecentErrors() {
  return errors.slice()
}

export function clearRecentErrors() {
  errors.length = 0
}

export function formatErrors(list = errors) {
  return list.map((e) => `${e.at}  ${e.text}`).join('\n')
}

/** Starts remembering uncaught errors. Call once, early. */
export function installErrorCapture(target = window) {
  target.addEventListener('error', (e) => recordError(e.error ?? e.message ?? 'Script error'))
  target.addEventListener('unhandledrejection', (e) => recordError(e.reason ?? 'Unhandled rejection'))
}

// ─────────── What the app tells us about itself ───────────

/**
 * Counts and open panels only: never file names, paths or document text.
 * `isVisible(id)` says whether the element with that id is showing.
 */
export function describeSession(state, isVisible = () => false, theme = '') {
  const open = [
    ['markup-ribbon', 'markup ribbon'],
    ['find-bar', 'find bar'],
    ['about-modal-backdrop', 'about'],
    ['shortcuts-modal-backdrop', 'keyboard shortcuts'],
    ['identity-modal-backdrop', 'signing identity'],
    ['modal-backdrop', 'signature'],
  ]
    .filter(([id]) => isVisible(id))
    .map(([, name]) => name)

  return {
    open_modules: open,
    active_screen: state.filePath ? 'document' : 'no document open',
    custom: {
      pages: String(state.pages.length),
      inserted_pdfs: String(Object.keys(state.sources ?? {}).length),
      zoom: state.zoom == null ? 'fit to width' : `${state.zoom}%`,
      signatures: String(state.signatures.length),
      annotations: String(state.annotations.length),
      form_fields: String(Object.keys(state.formFields ?? {}).length),
      unsaved_changes: state.dirty ? 'yes' : 'no',
      theme: theme || 'unknown',
    },
  }
}

/** Device details from the WebView; the version comes from the shell. */
export function describeEnvironment(nav = globalThis.navigator ?? {}) {
  const ua = String(nav.userAgent ?? '')
  const windows = /Windows NT ([\d.]+)/.exec(ua)
  const edge = /Edg\/([\d.]+)/.exec(ua)
  return {
    platform: windows ? 'Windows' : String(nav.platform ?? '').slice(0, 100),
    os: windows ? `Windows NT ${windows[1]}${/Win64; x64/.test(ua) ? ' x64' : ''}` : '',
    locale: String(nav.language ?? '').slice(0, 35),
    webview: edge ? `WebView2 ${edge[1]}` : '',
  }
}

// ─────────── Building the request ───────────

export function validateForm(form) {
  if (!form.message.trim()) return 'Tell us what happened or what you would like to see.'
  if (form.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) return 'That email address doesn’t look right.'
  return null
}

export function checkScreenshots(files) {
  if (files.length > MAX_SCREENSHOTS) return `Attach at most ${MAX_SCREENSHOTS} screenshots.`
  let total = 0
  for (const f of files) {
    if (!SCREENSHOT_TYPES.includes(f.type)) return `${f.name} isn’t a PNG, JPEG or WebP image.`
    if (f.size > MAX_SCREENSHOT_BYTES) return `${f.name} is larger than ${MAX_SCREENSHOT_BYTES / 1_000_000} MB.`
    total += f.size
  }
  if (total > MAX_ATTACHMENT_BYTES) return 'The screenshots are too large to send together. Remove one.'
  return null
}

/**
 * @param form       { type, summary, message, steps, email }
 * @param appInfo    from the shell's get_app_info
 * @param options    { includeSystem, session, environment }
 */
export function buildPayload(form, appInfo, options) {
  const payload = {
    product: PRODUCT,
    version: String(appInfo.version ?? ''),
    client: 'native',
    type: form.type,
    summary: form.summary.trim(),
    message: form.message.trim(),
    steps: form.steps.trim(),
  }
  if (form.email.trim()) payload.contact_email = form.email.trim()

  if (options.includeSystem) {
    const { platform, os, locale, webview } = options.environment
    Object.assign(payload, { platform, os, locale }, {
      open_modules: options.session.open_modules,
      active_screen: options.session.active_screen,
      custom: { ...options.session.custom, ...(webview ? { webview } : {}) },
    })
  }

  return payload
}

/**
 * The multipart body the shell will post, and its Content-Type (which carries the boundary).
 * Uses the WebView's own FormData encoder, so nothing is hand-built.
 */
export async function buildRequest(payload, screenshots, errorLog) {
  const data = new FormData()
  data.append('payload', JSON.stringify(payload))
  for (const file of screenshots) data.append('screenshot[]', file, file.name)
  if (errorLog) data.append('logs[]', new Blob([errorLog], { type: 'text/plain' }), 'basic-pdf-errors.log')

  const response = new Response(data)
  return {
    contentType: response.headers.get('Content-Type'),
    body: new Uint8Array(await response.arrayBuffer()),
  }
}

// ─────────── The dialog ───────────

let appInfo = { version: '' }
let canSend = true

const el = (id) => document.getElementById(id)
const isVisible = (id) => {
  const node = document.getElementById(id)
  return !!node && !node.hidden
}

export function initFeedback() {
  installErrorCapture()
  const backdrop = el('feedback-modal-backdrop')
  if (!backdrop) return

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop || e.target.closest('[data-action="close-feedback-modal"]')) closeFeedbackModal()
  })
  el('feedback-modal')?.addEventListener('submit', onSubmit)
  for (const id of ['feedback-include-system', 'feedback-include-errors']) {
    el(id)?.addEventListener('change', refreshPreview)
  }
  el('feedback-screenshots')?.addEventListener('change', () => {
    const problem = checkScreenshots([...el('feedback-screenshots').files])
    showStatus(problem ?? '', !!problem)
  })

  window.nativeAPI?.getAppInfo?.()
    .then((info) => {
      if (info && typeof info === 'object') {
        appInfo = info
        canSend = info.feedback !== 'false'
      }
    })
    .catch(console.error)
}

export function isFeedbackModalOpen() {
  return isVisible('feedback-modal-backdrop')
}

export function closeFeedbackModal() {
  const backdrop = el('feedback-modal-backdrop')
  if (backdrop) backdrop.hidden = true
}

export function openFeedbackModal() {
  el('feedback-modal')?.reset()
  el('feedback-submit').disabled = !canSend
  showStatus(canSend ? '' : 'This build of Basic PDF can’t send feedback.', !canSend)
  refreshPreview()
  el('feedback-modal-backdrop').hidden = false
  el('feedback-message')?.focus()
}

function currentSession() {
  return describeSession(appState, isVisible, document.documentElement.dataset.theme ?? '')
}

function refreshPreview() {
  const lines = []
  if (el('feedback-include-system')?.checked) {
    const payload = buildPayload(
      { type: 'other', summary: '', message: '', steps: '', email: '' },
      appInfo,
      { includeSystem: true, session: currentSession(), environment: describeEnvironment() },
    )
    const { product, version, platform, os, locale, open_modules, active_screen, custom } = payload
    lines.push('System information', JSON.stringify({ product, version, platform, os, locale, active_screen, open_modules, ...custom }, null, 2))
  }
  if (el('feedback-include-errors')?.checked) {
    const log = formatErrors()
    lines.push('', 'Recent errors', log || '(none since Basic PDF started)')
  }
  const preview = el('feedback-preview')
  if (preview) preview.textContent = lines.join('\n').trim() || 'Only your message and the details you fill in above.'
}

function showStatus(message, isError) {
  const status = el('feedback-status')
  if (!status) return
  status.textContent = message
  status.hidden = !message
  status.dataset.kind = isError ? 'error' : 'info'
}

async function onSubmit(e) {
  e.preventDefault()
  const form = {
    type: el('feedback-type').value,
    summary: el('feedback-summary').value,
    message: el('feedback-message').value,
    steps: el('feedback-steps').value,
    email: el('feedback-email').value,
  }
  const screenshots = [...el('feedback-screenshots').files]
  const problem = validateForm(form) ?? checkScreenshots(screenshots)
  if (problem) {
    showStatus(problem, true)
    return
  }

  const submit = el('feedback-submit')
  submit.disabled = true
  showStatus('Sending…', false)
  try {
    const includeSystem = el('feedback-include-system').checked
    const payload = buildPayload(form, appInfo, {
      includeSystem,
      session: currentSession(),
      environment: describeEnvironment(),
    })
    const errorLog = el('feedback-include-errors').checked ? formatErrors() : ''
    const { contentType, body } = await buildRequest(payload, screenshots, errorLog)
    await window.nativeAPI.sendFeedback(body, contentType)
    showStatus('Thank you! Your feedback was sent.', false)
    el('feedback-modal').reset()
    setTimeout(closeFeedbackModal, 1500)
  } catch (err) {
    showStatus(typeof err === 'string' ? err : 'Your feedback could not be sent. Please try again.', true)
  } finally {
    submit.disabled = !canSend
  }
}
