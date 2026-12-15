import { appState, subscribe, setPermissionDeniedHandler, isAllowed } from './state.js'
import { showToast, showNotice, hideNotice } from './main.js'
import { PERMISSION_DENIED, documentNotice, describeSignature, describeSecurity } from './security-text.js'

// Password prompt, the Signatures panel, the document banner for protected or
// signed files, and the parts of permission enforcement that live in the DOM
// (copying text). Edits a document forbids are refused in state.js dispatch().

// ───────────── Password prompt ─────────────

let pendingPassword = null

function closePasswordModal(value) {
  const backdrop = document.getElementById('password-modal-backdrop')
  if (backdrop) backdrop.hidden = true
  const input = document.getElementById('password-input')
  if (input) input.value = ''
  const resolve = pendingPassword
  pendingPassword = null
  resolve?.(value)
}

// Resolves with the typed password, or null when the user cancels.
export function askPassword(fileName, { retry = false } = {}) {
  const backdrop = document.getElementById('password-modal-backdrop')
  if (!backdrop) return Promise.resolve(null)
  if (pendingPassword) closePasswordModal(null)
  document.getElementById('password-modal-message').textContent =
    `${fileName || 'This document'} is protected. Enter the password to open it.`
  document.getElementById('password-modal-error').hidden = !retry
  backdrop.hidden = false
  const input = document.getElementById('password-input')
  input.value = ''
  setTimeout(() => input.focus(), 0)
  return new Promise((resolve) => {
    pendingPassword = resolve
  })
}

export function isPasswordPromptOpen() {
  return !!pendingPassword
}

// ───────────── Signatures panel ─────────────

function renderSignaturesPanel() {
  const list = document.getElementById('signatures-list')
  if (!list) return
  list.replaceChildren()
  for (const sig of appState.docSignatures) {
    const d = describeSignature(sig)
    const li = document.createElement('li')
    li.className = 'sig-entry'
    li.dataset.status = d.status
    const title = document.createElement('div')
    title.className = 'sig-entry-title'
    const dot = document.createElement('span')
    dot.className = 'sig-status-dot'
    dot.setAttribute('aria-hidden', 'true')
    const name = document.createElement('span')
    name.textContent = d.title
    title.append(dot, name)
    const summary = document.createElement('div')
    summary.textContent = d.summary
    li.append(title, summary)
    for (const line of d.details) {
      const el = document.createElement('div')
      el.className = 'sig-entry-detail'
      el.textContent = line
      li.append(el)
    }
    list.append(li)
  }
  document.getElementById('signatures-empty').hidden = appState.docSignatures.length > 0
  document.getElementById('signatures-security').textContent =
    describeSecurity(appState.security, appState.docMdp, appState.emptySignatureFields)
}

export function openSignaturesPanel() {
  if (!appState.filePath) return
  renderSignaturesPanel()
  const backdrop = document.getElementById('signatures-modal-backdrop')
  if (backdrop) backdrop.hidden = false
}

function closeSignaturesPanel() {
  const backdrop = document.getElementById('signatures-modal-backdrop')
  if (backdrop) backdrop.hidden = true
}

export function isSignaturesPanelOpen() {
  const backdrop = document.getElementById('signatures-modal-backdrop')
  return !!backdrop && !backdrop.hidden
}

// ───────────── Banner ─────────────

let lastNoticeKey = null

function refreshNotice() {
  const key = [appState.filePath, appState.docSignatures, appState.security, appState.docMdp]
  if (lastNoticeKey && key.every((v, i) => v === lastNoticeKey[i])) return
  lastNoticeKey = key
  if (!appState.filePath) {
    hideNotice()
    return
  }
  const text = documentNotice(appState)
  if (text) {
    showNotice(text, { label: 'Signatures and security', run: openSignaturesPanel })
  } else {
    hideNotice()
  }
  if (isSignaturesPanelOpen()) renderSignaturesPanel()
}

// ───────────── Init ─────────────

function selectionIsInDocument() {
  const sel = document.getSelection()
  const node = sel?.anchorNode
  const el = node?.nodeType === 1 ? node : node?.parentElement
  if (!el || el.closest('input, textarea, [contenteditable="true"]')) return false
  return !!el.closest('#preview-pane')
}

export function initSecurityUi() {
  const form = document.getElementById('password-modal')
  form?.addEventListener('submit', (e) => {
    e.preventDefault()
    closePasswordModal(document.getElementById('password-input').value)
  })
  for (const btn of document.querySelectorAll('[data-action="cancel-password"]')) {
    btn.addEventListener('click', () => closePasswordModal(null))
  }
  document.getElementById('password-modal-backdrop')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closePasswordModal(null)
    }
  })
  for (const btn of document.querySelectorAll('[data-action="close-signatures-modal"]')) {
    btn.addEventListener('click', closeSignaturesPanel)
  }
  document.getElementById('signatures-modal-backdrop')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeSignaturesPanel()
    }
  })

  setPermissionDeniedHandler((permission) => {
    showToast(PERMISSION_DENIED[permission] || "This document's security settings don't allow that.", 4000)
  })

  // Copying the document's text when the author does not allow it.
  document.addEventListener('copy', (e) => {
    if (!appState.filePath || isAllowed('copy') || !selectionIsInDocument()) return
    e.preventDefault()
    showToast(PERMISSION_DENIED.copy, 3000)
  }, true)

  subscribe(refreshNotice)
}
