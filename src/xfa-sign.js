import { appState, dispatch } from './state.js'
import { readXfaTemplate, findXfaSignatureFields, mapXfaSignatureBoxes } from './xfa-template.js'
import { refreshIdentities, getIdentities, isExpired, openIdentityModal } from './identities.js'

// Signature fields of XFA forms (features/feature-xfa.md). pdf.js lays them out
// as empty boxes; this module draws the caption, a "Click to sign" button, and
// the signature once it is there.
//
// Signing a field sets fieldValues.xfasig to { som, identityId, signerLabel }
// (one per save, undoable). saveXfaDocument() then adds an invisible signature
// field named after the XFA field's SOM name and has the shell sign the file.
// Once saved, the file's signature with that field name is shown in the box.

export const XFA_SIGNATURE_KEY = 'xfasig'

// pdf.js element id -> { name, som, caption }, for the open document.
let boxes = new Map()

export function setXfaSignatureBoxes(map) {
  boxes = map || new Map()
}

// Reads the signature fields of an XFA document and finds their boxes in the
// pages pdf.js laid out. pdfLibDoc: the file as pdf-lib loaded it.
export async function prepareXfaSignatures(pdfLibDoc, pdfJsDoc) {
  setXfaSignatureBoxes(null)
  const fields = findXfaSignatureFields(readXfaTemplate(pdfLibDoc))
  if (!fields.length) return fields
  try {
    const pages = []
    for (let i = 1; i <= pdfJsDoc.numPages; i++) pages.push(await (await pdfJsDoc.getPage(i)).getXfa())
    setXfaSignatureBoxes(mapXfaSignatureBoxes(pages, fields))
  } catch (err) {
    console.error('finding XFA signature boxes failed', err)
  }
  return fields
}

export function pendingXfaSignature(fieldValues = appState.fieldValues) {
  const v = fieldValues?.[XFA_SIGNATURE_KEY]
  return v && v.som && v.identityId ? v : null
}

function docSignatureFor(som) {
  return appState.docSignatures.find((s) => s.fieldName === som) || null
}

function pad(n) {
  return String(n).padStart(2, '0')
}

// "2026.11.30 09:24:19 -05'00'", the way Adobe writes the date in a signature.
export function signatureDateText(date) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${sign}${pad(Math.floor(abs / 60))}'${pad(abs % 60)}'`
}

function signedAppearance(name, dateText, note) {
  const wrap = document.createElement('div')
  wrap.className = 'xfa-sig-signed'
  const big = document.createElement('div')
  big.className = 'xfa-sig-name'
  big.textContent = name
  const small = document.createElement('div')
  small.className = 'xfa-sig-detail'
  small.textContent = `Digitally signed by ${name}` + (dateText ? `\nDate: ${dateText}` : '')
  wrap.append(big, small)
  if (note) {
    const n = document.createElement('div')
    n.className = 'xfa-sig-note'
    n.textContent = note
    wrap.appendChild(n)
  }
  return wrap
}

// Draws the signature boxes inside an XFA page that XfaLayer just laid out.
export function decorateXfaSignatureBoxes(layer, intent = 'display') {
  if (!boxes.size) return
  const pending = pendingXfaSignature()
  for (const [id, field] of boxes) {
    const el = layer.querySelector(`[data-element-id="${CSS.escape(id)}"]`)
    const host = el?.parentElement
    if (!host) continue
    host.querySelector(':scope > .xfa-sig')?.remove()
    const box = document.createElement('div')
    box.className = 'xfa-sig'
    if (field.caption) {
      const caption = document.createElement('div')
      caption.className = 'xfa-sig-caption'
      caption.textContent = field.caption
      box.appendChild(caption)
    }
    const body = document.createElement('div')
    body.className = 'xfa-sig-body'
    const signed = docSignatureFor(field.som)
    if (signed) {
      body.appendChild(signedAppearance(signed.name || 'Unknown signer', signed.time ? signatureDateText(signed.time) : ''))
    } else if (pending && pending.som === field.som) {
      body.appendChild(signedAppearance(pending.signerLabel, '', intent === 'display' ? 'Signed when you save' : ''))
      if (intent === 'display') addSignButton(body, field, 'Change…')
    } else if (intent === 'display') {
      addSignButton(body, field, 'Click to sign')
    }
    box.appendChild(body)
    host.appendChild(box)
  }
}

function addSignButton(body, field, label) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'xfa-sig-button'
  btn.textContent = label
  btn.title = field.caption || 'Sign this field'
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    openSignPopover(btn, field)
  })
  body.appendChild(btn)
}

// ─────────── Sign popover ───────────

let popover = null

function closeSignPopover() {
  popover?.remove()
  popover = null
  document.removeEventListener('mousedown', onOutside, true)
  document.removeEventListener('keydown', onKey, true)
}

function onOutside(e) {
  if (popover && !popover.contains(e.target)) closeSignPopover()
}

function onKey(e) {
  if (e.key === 'Escape') {
    e.stopPropagation()
    closeSignPopover()
  }
}

async function openSignPopover(anchor, field) {
  closeSignPopover()
  const identities = await refreshIdentities()
  popover = document.createElement('div')
  popover.className = 'xfa-sign-popover'
  popover.setAttribute('role', 'dialog')
  popover.setAttribute('aria-label', 'Sign this field')

  const title = document.createElement('div')
  title.className = 'xfa-sign-title'
  title.textContent = field.caption || 'Sign this field'
  popover.appendChild(title)

  const reopen = async () => {
    await refreshIdentities()
    openSignPopover(anchor, field)
  }

  if (!identities.length) {
    const p = document.createElement('p')
    p.className = 'xfa-sign-text'
    p.textContent = 'You need a signing identity (a certificate) to sign. Import one, or create a self-signed one on this computer.'
    const actions = document.createElement('div')
    actions.className = 'xfa-sign-actions'
    const imp = button('Import…', 'btn-secondary', () => { closeSignPopover(); openIdentityModal('import', reopen) })
    const gen = button('Create self-signed…', 'btn-secondary', () => { closeSignPopover(); openIdentityModal('self', reopen) })
    actions.append(imp, gen)
    popover.append(p, actions)
  } else {
    const pending = pendingXfaSignature()
    const select = document.createElement('select')
    select.setAttribute('aria-label', 'Signing identity')
    for (const id of identities) {
      const o = document.createElement('option')
      o.value = id.id
      o.textContent = `${id.label}${id.selfSigned ? ' (self-signed)' : ''}${isExpired(id) ? ' (expired)' : ''}`
      select.appendChild(o)
    }
    if (pending && identities.some((i) => i.id === pending.identityId)) select.value = pending.identityId
    const p = document.createElement('p')
    p.className = 'xfa-sign-text'
    p.textContent = pending && pending.som !== field.som
      ? 'The signature you added to another field will move here. The file is signed when you save it.'
      : 'The file is signed when you save it. Change the form first: edits after signing break the signature.'
    const actions = document.createElement('div')
    actions.className = 'xfa-sign-actions'
    if (pending && pending.som === field.som) {
      actions.appendChild(button('Remove', 'btn-secondary', () => {
        dispatch({ type: 'SET_FIELD_VALUE', key: XFA_SIGNATURE_KEY, value: null, history: true })
        closeSignPopover()
      }))
    }
    actions.appendChild(button('Cancel', 'btn-secondary', closeSignPopover))
    actions.appendChild(button('Sign', 'btn-primary', () => {
      const identity = getIdentities().find((i) => i.id === select.value)
      if (!identity) return
      dispatch({
        type: 'SET_FIELD_VALUE',
        key: XFA_SIGNATURE_KEY,
        value: { som: field.som, identityId: identity.id, signerLabel: identity.subjectCn || identity.label },
        history: true,
      })
      closeSignPopover()
    }))
    popover.append(select, p, actions)
  }

  document.body.appendChild(popover)
  const r = anchor.getBoundingClientRect()
  const w = popover.offsetWidth
  const h = popover.offsetHeight
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8))
  const top = r.bottom + 6 + h > window.innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6
  popover.style.left = left + 'px'
  popover.style.top = top + 'px'
  document.addEventListener('mousedown', onOutside, true)
  document.addEventListener('keydown', onKey, true)
  popover.querySelector('select, button')?.focus()
}

function button(label, className, onClick) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = className
  b.textContent = label
  b.addEventListener('click', onClick)
  return b
}
