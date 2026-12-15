import { appState, dispatch, isAllowed } from './state.js'
import { getPdfDocFor, getPageTextContent } from './renderer.js'
import { runButtonAction, runCalculations, extraActionsFor, fieldHiddenOverride, clearVisibility } from './form-actions.js'
import { showToast } from './main.js'
import { parseFieldRules, commitFieldValue, displayValue, keystrokeAllowed, formatHasDate, parseDate, toIsoDate, pickedDateValue } from './form-format.js'

// Fill-in AcroForm fields (text, checkbox, radio, dropdown, list box).
//
// Field edits live in appState.fieldValues keyed by `${sourceId}:${fieldName}`
// (the fully-qualified AcroForm name), never by page index, so they survive page
// reorder / delete / duplicate. appState.formFields records which source pages
// carry fillable widgets (`${sourceId}:${originalIndex}` -> true).
//
// Widgets are plain DOM controls laid over the page canvas. pdf.js already paints
// each field's original appearance on the canvas; the controls are opaque so the
// old value never shows through.

const FILLABLE_SUBTYPE = 'Widget'

export function fieldKey(sourceId, fieldName) {
  return `${sourceId}:${fieldName}`
}

export function pageFormKey(sourceId, originalIndex) {
  return `${sourceId}:${originalIndex}`
}

export function pageHasForm(entry) {
  return !!entry && entry.originalIndex >= 0 && !!appState.formFields[pageFormKey(entry.sourceId, entry.originalIndex)]
}

function isFillable(obj) {
  if (!obj || obj.hidden || obj.editable === false) return false
  return ['text', 'checkbox', 'radiobutton', 'combobox', 'listbox'].includes(obj.type)
}

// Cheap on documents without a form: getFieldObjects() resolves to null.
export async function detectForms(sourceId) {
  clearVisibility(sourceId)
  const doc = getPdfDocFor(sourceId)
  if (!doc) return { fields: {}, xfa: false }
  let xfa = false
  try {
    xfa = !!doc.isPureXfa
  } catch {}
  // An inserted file is opened without XFA layout, so isPureXfa is false there:
  // an XFA form with no AcroForm fields still shows in the document info.
  if (!xfa) {
    try {
      const info = (await doc.getMetadata())?.info
      xfa = !!(info?.IsXFAPresent && !info?.IsAcroFormPresent)
    } catch {}
  }
  if (xfa) return { fields: {}, xfa: true }
  let objects = null
  try {
    objects = await doc.getFieldObjects()
  } catch (err) {
    console.error('form detection failed', err)
  }
  const fields = {}
  if (objects) {
    for (const list of Object.values(objects)) {
      for (const obj of list) {
        // Push buttons need the form layer too (links, reset), even on pages with no input.
        if ((isFillable(obj) || obj.type === 'button') && Number.isInteger(obj.page)) fields[pageFormKey(sourceId, obj.page)] = true
      }
    }
  }
  return { fields, xfa: false }
}

// ─────────── Widgets ───────────

function rectOverlap(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

function currentValue(key, fallback) {
  return Object.prototype.hasOwnProperty.call(appState.fieldValues, key) ? appState.fieldValues[key] : fallback
}

function asText(v) {
  if (Array.isArray(v)) return v.join(', ')
  return v == null ? '' : String(v)
}

function fontSizeFor(annot, heightPx, scale, multiline) {
  const pt = annot.defaultAppearanceData?.fontSize
  if (pt && pt > 0) return pt * scale
  return multiline ? 12 * scale : Math.max(8, Math.min(heightPx * 0.62, 18 * scale))
}

// Format / validation rules of each text field on screen, by field key. Filled
// as widgets are built; see form-format.js.
const fieldRules = new Map()

function hasRules(rules) {
  return !!(rules && (rules.format || rules.range))
}

function makeControl(annot, key, heightPx, scale, rules) {
  if (annot.checkBox) {
    const el = document.createElement('input')
    el.type = 'checkbox'
    const v = currentValue(key, annot.fieldValue)
    el.checked = v === true || (v != null && v !== false && v !== 'Off' && String(v) === String(annot.exportValue ?? 'Yes'))
    el.dataset.kind = 'checkbox'
    el.setAttribute('aria-label', annot.alternativeText || annot.fieldName)
    return el
  }
  if (annot.radioButton) {
    const el = document.createElement('input')
    el.type = 'radio'
    el.name = key
    el.value = String(annot.buttonValue ?? '')
    const v = currentValue(key, annot.fieldValue)
    el.checked = v != null && String(v) === String(annot.buttonValue)
    el.dataset.kind = 'radio'
    el.setAttribute('aria-label', annot.alternativeText || annot.fieldName)
    return el
  }
  if (annot.fieldType === 'Ch') {
    const el = document.createElement('select')
    el.dataset.kind = annot.combo ? 'combo' : 'list'
    if (annot.multiSelect) el.multiple = true
    if (!annot.combo) el.size = Math.max(2, Math.floor(heightPx / (14 * scale)) || 2)
    const v = currentValue(key, annot.fieldValue)
    const selected = new Set((Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map(String))
    // Without a stored value a combo would silently show its first entry.
    if (annot.combo && selected.size === 0) {
      const blank = document.createElement('option')
      blank.value = ''
      blank.selected = true
      el.appendChild(blank)
    }
    for (const opt of annot.options || []) {
      const o = document.createElement('option')
      o.value = String(opt.exportValue ?? opt.displayValue ?? '')
      o.textContent = String(opt.displayValue ?? opt.exportValue ?? '')
      o.selected = selected.has(o.value)
      el.appendChild(o)
    }
    el.style.fontSize = fontSizeFor(annot, heightPx, scale, false) + 'px'
    el.setAttribute('aria-label', annot.alternativeText || annot.fieldName)
    return el
  }
  // Text field.
  const multiline = !!annot.multiLine
  const el = document.createElement(multiline ? 'textarea' : 'input')
  if (!multiline) el.type = annot.password ? 'password' : 'text'
  // A value straight from the PDF is shown the way its Format action would
  // show it ("1234.5" as "$1,234.50"); the user's own entries are already formatted.
  const stored = Object.prototype.hasOwnProperty.call(appState.fieldValues, key)
  el.value = asText(stored ? appState.fieldValues[key] : displayValue(rules, annot.fieldValue))
  if (annot.maxLen) el.maxLength = annot.maxLen
  el.dataset.kind = 'text'
  el.spellcheck = false
  el.style.fontSize = fontSizeFor(annot, heightPx, scale, multiline) + 'px'
  const align = ['left', 'center', 'right'][annot.textAlignment] || 'left'
  el.style.textAlign = align
  el.setAttribute('aria-label', annot.alternativeText || annot.fieldName)
  return el
}

// Transparent click target over a push button. pdf.js already painted the
// button's own appearance on the canvas.
export function isActionableLink(annot) {
  return !!annot && annot.subtype === 'Link' && !!(annot.url || annot.dest || annot.action) && Array.isArray(annot.rect)
}

// Plain-text web addresses. Word's "print to PDF" often drops the link
// annotation and leaves only the text; other readers still make it clickable.
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'`]+/gi

// items: pdf.js text items. Returns [{ url, rect: [x1, y1, x2, y2] }] in PDF
// user space. Position inside an item is estimated from the character offset.
export function findTextUrls(items) {
  const out = []
  for (const it of items || []) {
    const str = it?.str
    if (typeof str !== 'string' || str.length < 4 || !Array.isArray(it.transform)) continue
    URL_RE.lastIndex = 0
    let m
    while ((m = URL_RE.exec(str))) {
      let text = m[0].replace(/[.,;:!?)\]}]+$/, '')
      if (text.length < 5) continue
      const x = it.transform[4]
      const y = it.transform[5]
      const w = it.width || 0
      const h = it.height || Math.abs(it.transform[3]) || 10
      const x1 = x + (w * m.index) / str.length
      const x2 = x + (w * (m.index + text.length)) / str.length
      out.push({ url: /^www\./i.test(text) ? 'https://' + text : text, rect: [x1, y - h * 0.2, x2, y + h * 0.9] })
    }
  }
  return out
}

function makeButtonOverlay(annot, viewport, entry, extras, kind = 'button') {
  const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(annot.rect)
  const el = document.createElement('button')
  el.type = 'button'
  el.className = kind === 'link' ? 'form-button form-link' : 'form-button'
  if (kind === 'link') el.title = annot.url || ''
  el.style.left = Math.min(x1, x2) + 'px'
  el.style.top = Math.min(y1, y2) + 'px'
  el.style.width = Math.abs(x2 - x1) + 'px'
  el.style.height = Math.abs(y2 - y1) + 'px'
  el.setAttribute('aria-label', annot.alternativeText || annot.fieldName || annot.url || (kind === 'link' ? 'Link' : 'Button'))
  el.addEventListener('click', async () => {
    const handled = await runButtonAction(entry, annot, (key, value) => syncSiblings(null, key, value), extras, applyVisibility)
    if (!handled) showToast("This button's action isn't supported in Basic PDF")
  })
  return el
}

// Builds the widgets for one page. Returns the number of controls created.
export async function renderFormLayer(view, page, viewport, entry) {
  const layer = view.formLayer
  if (!layer) return 0
  layer.replaceChildren()
  // Blank pages have nothing to read. Other pages are always scanned: link
  // annotations exist in PDFs that have no form.
  if (!entry || entry.originalIndex < 0) return 0
  let annots
  try {
    annots = await page.getAnnotations({ intent: 'display' })
  } catch (err) {
    console.error('could not read form widgets', err)
    return 0
  }
  const scale = viewport.scale
  const frag = document.createDocumentFragment()
  let count = 0
  for (const annot of annots) {
    if (isActionableLink(annot)) {
      frag.appendChild(makeButtonOverlay(annot, viewport, entry, [], 'link'))
      count++
      continue
    }
    if (annot.subtype !== FILLABLE_SUBTYPE || !annot.fieldName) continue
    if (annot.pushButton) {
      if (!annot.isTooltipOnly && !annot.hidden) {
        const extras = await extraActionsFor(entry.sourceId, entry.originalIndex, annot)
        frag.appendChild(makeButtonOverlay(annot, viewport, entry, extras))
        count++
      }
      continue
    }
    // A read-only field is still shown if a script fills it in (calculated totals).
    if ((annot.readOnly && !annot.actions?.Calculate) || annot.fieldType === 'Sig') continue
    if (!['Tx', 'Btn', 'Ch'].includes(annot.fieldType)) continue
    const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(annot.rect)
    const left = Math.min(x1, x2)
    const top = Math.min(y1, y2)
    const width = Math.abs(x2 - x1)
    const height = Math.abs(y2 - y1)
    if (width < 2 || height < 2) continue
    const key = fieldKey(entry.sourceId, annot.fieldName)
    const wrap = document.createElement('div')
    wrap.className = 'form-widget'
    wrap.style.left = left + 'px'
    wrap.style.top = top + 'px'
    wrap.style.width = width + 'px'
    wrap.style.height = height + 'px'
    wrap.dataset.key = key
    wrap.dataset.origHidden = annot.hidden ? '1' : ''
    wrap.dataset.vx = String(left / scale)
    wrap.dataset.vy = String(top / scale)
    wrap.dataset.vw = String(width / scale)
    wrap.dataset.vh = String(height / scale)
    const rules = annot.fieldType === 'Tx' ? parseFieldRules(annot.actions) : null
    if (hasRules(rules)) fieldRules.set(key, { ...rules, name: annot.fieldName })
    else fieldRules.delete(key)
    const control = makeControl(annot, key, height, scale, rules)
    if (annot.readOnly) control.readOnly = true
    // The document's security settings or certification forbid filling in.
    if (!isAllowed('fillForms') && control.tagName !== 'BUTTON') control.disabled = true
    control.dataset.key = key
    if (rules?.format?.kind === 'date') control.placeholder = rules.format.format
    if (annot.required && !annot.readOnly) {
      wrap.classList.add('form-widget-required')
      control.required = true
      control.setAttribute('aria-required', 'true')
    }
    setWidgetVisibility(wrap)
    wrap.appendChild(control)
    if (rules?.format?.kind === 'date' && formatHasDate(rules.format.format) && !annot.readOnly && !control.disabled && control.tagName === 'INPUT') {
      wrap.appendChild(makeDatePickerButton(control, rules.format.format))
      wrap.classList.add('form-widget-date')
    }
    markMissing(control)
    frag.appendChild(wrap)
    count++
  }
  // URLs that are only text, unless a real link annotation already covers them.
  try {
    const content = await getPageTextContent(entry.sourceId, entry.originalIndex)
    const real = annots.filter(isActionableLink)
    const redacts = appState.annotations.filter((a) => a.type === 'redact' && a.pageIndex === view.index)
    for (const hit of findTextUrls(content?.items)) {
      const [ax1, ay1, ax2, ay2] = hit.rect
      if (real.some((a) => a.rect[0] < ax2 && a.rect[2] > ax1 && a.rect[1] < ay2 && a.rect[3] > ay1)) continue
      const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(hit.rect)
      const box = { x: Math.min(x1, x2) / scale, y: Math.min(y1, y2) / scale, width: Math.abs(x2 - x1) / scale, height: Math.abs(y2 - y1) / scale }
      if (redacts.some((a) => a.rects.some((r) => rectOverlap(r, box)))) continue
      frag.appendChild(makeButtonOverlay({ subtype: 'Link', url: hit.url, rect: hit.rect }, viewport, entry, [], 'link'))
      count++
    }
  } catch (err) {
    console.error('could not scan text for links', err)
  }
  layer.appendChild(frag)
  applyFormRedactionLocks(view)
  return count
}

// 'off': hidden in the PDF itself, nothing painted underneath. 'cover': hidden by
// a Hide action, so the field's painted appearance must be covered.
function setWidgetVisibility(wrap) {
  const override = fieldHiddenOverride(wrap.dataset.key)
  const hidden = override === undefined ? wrap.dataset.origHidden === '1' : override
  if (!hidden) delete wrap.dataset.vis
  else wrap.dataset.vis = wrap.dataset.origHidden === '1' ? 'off' : 'cover'
}

function applyVisibility(key) {
  for (const wrap of document.querySelectorAll('#preview-pages .form-widget')) {
    if (wrap.dataset.key === key) setWidgetVisibility(wrap)
  }
}

// A redaction over a widget hides it in the preview (the page is flattened to an
// image on save, so the field would not survive there anyway).
export function applyFormRedactionLocks(view) {
  const layer = view?.formLayer
  if (!layer || !layer.firstChild) return
  const redacts = appState.annotations.filter((a) => a.type === 'redact' && a.pageIndex === view.index)
  for (const wrap of layer.querySelectorAll('.form-widget')) {
    const box = {
      x: Number(wrap.dataset.vx),
      y: Number(wrap.dataset.vy),
      width: Number(wrap.dataset.vw),
      height: Number(wrap.dataset.vh),
    }
    const covered = redacts.some((a) => a.rects.some((r) => rectOverlap(r, box)))
    wrap.classList.toggle('form-widget-redacted', covered)
  }
}

// ─────────── Edits ───────────

let freshGesture = true

function readValue(el) {
  switch (el.dataset.kind) {
    case 'checkbox':
      return el.checked
    case 'radio':
      return el.value
    case 'list':
    case 'combo':
      return el.multiple ? [...el.selectedOptions].map((o) => o.value) : el.value
    default:
      return el.value
  }
}

function syncSiblings(source, key, value) {
  for (const el of document.querySelectorAll('#preview-pages .form-widget [data-key]')) {
    if (el === source || el.dataset.key !== key) continue
    const kind = el.dataset.kind
    if (kind === 'text') el.value = asText(value)
    else if (kind === 'checkbox') el.checked = value === true
    else if (kind === 'radio') el.checked = String(value) === el.value
    else if (kind === 'combo' || kind === 'list') {
      const sel = new Set((Array.isArray(value) ? value : [value]).map(String))
      for (const o of el.options) o.selected = sel.has(o.value)
    }
  }
}

// Required fields that are still empty get a red outline (Acrobat's
// "highlight required fields"). Saving is not blocked, as in Acrobat Reader.
function isEmptyValue(el) {
  switch (el.dataset.kind) {
    case 'checkbox':
      return false
    case 'radio':
      return !el.checked && !document.querySelector(`#preview-pages .form-widget [data-key="${CSS.escape(el.dataset.key)}"]:checked`)
    case 'list':
    case 'combo':
      return el.multiple ? el.selectedOptions.length === 0 : !el.value
    default:
      return !String(el.value).trim()
  }
}

function markMissing(el) {
  const wrap = el.closest?.('.form-widget')
  if (!wrap || !wrap.classList.contains('form-widget-required')) return
  wrap.classList.toggle('form-widget-missing', isEmptyValue(el))
}

function refreshMissing(key) {
  for (const el of document.querySelectorAll('#preview-pages .form-widget-required [data-key]')) {
    if (el.dataset.key === key) markMissing(el)
  }
}

// The value each text control had when it last gained focus or was committed,
// so a rejected entry can be put back.
const committedValues = new WeakMap()

function setFieldValue(el, key, value) {
  el.value = value
  dispatch({ type: 'SET_FIELD_VALUE', key, value, history: false })
  syncSiblings(el, key, value)
  runCalculations((k, v) => syncSiblings(null, k, v)).catch((err) => console.error('calculation failed', err))
}

// Calendar button on a date field, like Acrobat's date picker. It opens the
// system date picker of a hidden <input type="date"> and writes the chosen day
// in the field's own format.
function makeDatePickerButton(control, fmt) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'form-date-button'
  btn.tabIndex = -1
  btn.title = 'Pick a date'
  btn.setAttribute('aria-label', 'Pick a date')
  const picker = document.createElement('input')
  picker.type = 'date'
  picker.className = 'form-date-picker'
  picker.tabIndex = -1
  picker.setAttribute('aria-hidden', 'true')
  // Keep the text field focused, so opening the picker doesn't commit a half-typed entry.
  btn.addEventListener('mousedown', (e) => e.preventDefault())
  btn.addEventListener('click', () => {
    const current = parseDate(control.value, fmt)
    picker.value = toIsoDate(current || new Date())
    try {
      picker.showPicker()
    } catch {
      picker.focus()
      picker.click()
    }
  })
  picker.addEventListener('change', () => {
    const value = pickedDateValue(picker.value, fmt, control.value)
    if (value == null) return
    const key = control.dataset.key
    dispatch({ type: 'SET_FIELD_VALUE', key, value, history: true })
    setFieldValue(control, key, value)
    committedValues.set(control, value)
    refreshMissing(key)
    control.focus()
  })
  const box = document.createElement('span')
  box.className = 'form-date-box'
  box.append(btn, picker)
  return box
}

// Acrobat stops on a rejected entry with a warning and puts the cursor back in
// the field. One dialog at a time; closing it refocuses the field.
let warningOpen = false

function showFieldWarning(el, message, fieldName) {
  if (warningOpen) return
  let dlg = document.getElementById('form-warning-dialog')
  if (!dlg) {
    dlg = document.createElement('dialog')
    dlg.id = 'form-warning-dialog'
    dlg.innerHTML = '<div class="modal-header"><h2>Invalid entry</h2></div><div class="modal-body"><p class="form-warning-message"></p><p class="form-warning-field"></p><div class="modal-row"><div class="modal-spacer"></div><button type="button" class="btn-primary">OK</button></div></div>'
    dlg.querySelector('button').addEventListener('click', () => dlg.close())
    document.body.appendChild(dlg)
  }
  dlg.querySelector('.form-warning-message').textContent = message
  dlg.querySelector('.form-warning-field').textContent = fieldName ? `Field: ${fieldName}` : ''
  warningOpen = true
  dlg.addEventListener(
    'close',
    () => {
      warningOpen = false
      if (el.isConnected) {
        el.focus()
        el.select?.()
      }
    },
    { once: true },
  )
  dlg.showModal()
  dlg.querySelector('button').focus()
}

// Blur / Enter on a text field: reformat it (dates, numbers, phone numbers...)
// or, if the entry can't be read in the field's format or is out of range,
// warn and restore the previous value, as Acrobat does.
function commitText(el) {
  const key = el.dataset.key
  const rules = fieldRules.get(key)
  if (rules && !el.readOnly) {
    const result = commitFieldValue(rules, el.value)
    if (!result.ok) {
      setFieldValue(el, key, committedValues.get(el) ?? '')
      showFieldWarning(el, result.message, rules.name)
    } else if (result.value !== el.value) {
      setFieldValue(el, key, result.value)
    }
  }
  committedValues.set(el, el.value)
  refreshMissing(key)
}

// Formats the field that still has focus (called before save and print).
export function commitActiveField() {
  if (typeof document === 'undefined') return
  const el = document.activeElement
  if (el?.dataset?.kind === 'text' && el.closest?.('#preview-pages .form-widget')) commitText(el)
}

function onEdit(e) {
  const el = e.target.closest?.('.form-widget [data-key]')
  if (!el) return
  const kind = el.dataset.kind
  // Typing coalesces into one undo step per focus; discrete controls push one each.
  const history = kind === 'text' ? freshGesture : true
  if (kind === 'text') freshGesture = false
  const key = el.dataset.key
  const value = readValue(el)
  dispatch({ type: 'SET_FIELD_VALUE', key, value, history })
  syncSiblings(el, key, value)
  refreshMissing(key)
  runCalculations((k, v) => syncSiblings(null, k, v)).catch((err) => console.error('calculation failed', err))
}

export function initForms() {
  const host = document.getElementById('preview-pages')
  if (!host) return
  host.addEventListener('focusin', (e) => {
    freshGesture = true
    const el = e.target
    if (el?.dataset?.kind === 'text' && el.closest('.form-widget')) committedValues.set(el, el.value)
  })
  // Number and special-format fields refuse letters as they are typed.
  host.addEventListener('beforeinput', (e) => {
    const el = e.target
    if (el?.dataset?.kind !== 'text' || e.inputType !== 'insertText') return
    if (!keystrokeAllowed(fieldRules.get(el.dataset.key), e.data)) e.preventDefault()
  })
  host.addEventListener('input', (e) => {
    if (e.target.dataset?.kind === 'text') onEdit(e)
  })
  host.addEventListener('change', (e) => {
    if (e.target.dataset?.kind === 'text') {
      if (e.target.closest('.form-widget')) commitText(e.target)
    } else onEdit(e)
  })
}

// ─────────── Redaction flatten support ───────────

// pages flattened to an image are drawn by pdf.js itself, so hand it the user's
// edits through annotationStorage before rendering (annotationMode ENABLE_STORAGE).
export async function applyFormValuesToStorage(pdfJsDoc, sourceId, originalIndex) {
  let objects = null
  try {
    objects = await pdfJsDoc.getFieldObjects()
  } catch {
    return
  }
  if (!objects) return
  const storage = pdfJsDoc.annotationStorage
  for (const [name, list] of Object.entries(objects)) {
    const key = fieldKey(sourceId, name)
    if (!Object.prototype.hasOwnProperty.call(appState.fieldValues, key)) continue
    const value = appState.fieldValues[key]
    for (const obj of list) {
      if (obj.page !== originalIndex || !obj.id) continue
      if (obj.type === 'checkbox') storage.setValue(obj.id, { value: value === true })
      else if (obj.type === 'radiobutton') {
        const mine = obj.exportValues ?? obj.buttonValue
        storage.setValue(obj.id, { value: String(value) === String(mine) })
      } else storage.setValue(obj.id, { value })
    }
  }
}
