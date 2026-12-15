// Field formatting and validation, the way Acrobat does it for the scripts its
// form designer writes: AFDate_*, AFTime_*, AFNumber_*, AFPercent_*,
// AFSpecial_* and AFRange_Validate.
//
// Like form-actions.js, nothing here runs PDF JavaScript. The script text that
// pdf.js reports for a field's Format / Keystroke / Validate actions is matched
// against those well-known call shapes and the arguments are read as data. Any
// other script is ignored.
//
// Pure module (no DOM, no state), so it is unit-tested directly.

// ─────────── Parsing the field's actions ───────────

// Acrobat's AFDate_Format(n) / AFTime_Format(n) index tables (AForm.js).
export const DATE_FORMATS = [
  'm/d', 'm/d/yy', 'mm/dd/yy', 'mm/yy', 'd-mmm', 'd-mmm-yy', 'dd-mmm-yy', 'yy-mm-dd',
  'mmm-yy', 'mmmm-yy', 'mmm d, yyyy', 'mmmm d, yyyy', 'm/d/yy h:MM tt', 'm/d/yy HH:MM',
]
export const TIME_FORMATS = ['HH:MM', 'h:MM tt', 'HH:MM:ss', 'h:MM:ss tt']

// Reads one JS string literal ("..." or '...') at the start of `s`.
function readString(s) {
  const m = /^\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/.exec(s)
  return m ? unescapeJs(m[2]) : null
}

// JS string escapes as Acrobat writes them ("\u0024" for $ in currency fields).
const SIMPLE_ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' }
function unescapeJs(s) {
  return s.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, e) => {
    if (e[0] === 'u' && e.length > 1) return String.fromCodePoint(parseInt(e.replace(/[u{}]/g, ''), 16))
    if (e[0] === 'x' && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16))
    return SIMPLE_ESCAPES[e] ?? e
  })
}

// The argument list of the first call to `fn` in `script`, as raw text.
function callArgs(script, fn) {
  if (typeof script !== 'string') return null
  const m = new RegExp(`\\b${fn}\\s*\\(`).exec(script)
  if (!m) return null
  let depth = 1
  let quote = null
  const start = m.index + m[0].length
  for (let i = start; i < script.length; i++) {
    const c = script[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return script.slice(start, i)
  }
  return null
}

// Splits "2, 0, 'a,b', true" into ['2', '0', "'a,b'", 'true'].
function splitArgs(args) {
  const out = []
  let cur = ''
  let quote = null
  for (let i = 0; i < args.length; i++) {
    const c = args[i]
    if (quote) {
      cur += c
      if (c === '\\') cur += args[++i] ?? ''
      else if (c === quote) quote = null
    } else if (c === '"' || c === "'") {
      quote = c
      cur += c
    } else if (c === ',') {
      out.push(cur.trim())
      cur = ''
    } else cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

function argNumber(a, fallback = 0) {
  const n = Number(a)
  return Number.isFinite(n) ? n : fallback
}

function argBool(a) {
  return a === 'true' || (a != null && a !== 'false' && Number(a) !== 0 && a !== '')
}

function argString(a) {
  return a == null ? '' : readString(a) ?? ''
}

// One script (a Format or Keystroke action) -> a format spec, or null.
export function parseFormatScript(script) {
  if (typeof script !== 'string') return null
  let a
  if ((a = callArgs(script, 'AFDate_FormatEx')) != null || (a = callArgs(script, 'AFDate_KeystrokeEx')) != null) {
    const fmt = argString(splitArgs(a)[0])
    return fmt ? { kind: 'date', format: fmt } : null
  }
  if ((a = callArgs(script, 'AFDate_Format')) != null || (a = callArgs(script, 'AFDate_Keystroke')) != null) {
    const fmt = DATE_FORMATS[argNumber(splitArgs(a)[0], -1)]
    return fmt ? { kind: 'date', format: fmt } : null
  }
  if ((a = callArgs(script, 'AFTime_FormatEx')) != null || (a = callArgs(script, 'AFTime_KeystrokeEx')) != null) {
    const fmt = argString(splitArgs(a)[0])
    return fmt ? { kind: 'date', format: fmt } : null
  }
  if ((a = callArgs(script, 'AFTime_Format')) != null || (a = callArgs(script, 'AFTime_Keystroke')) != null) {
    const fmt = TIME_FORMATS[argNumber(splitArgs(a)[0], -1)]
    return fmt ? { kind: 'date', format: fmt } : null
  }
  if ((a = callArgs(script, 'AFPercent_Format')) != null || (a = callArgs(script, 'AFPercent_Keystroke')) != null) {
    const p = splitArgs(a)
    return {
      kind: 'percent',
      decimals: Math.max(0, Math.min(10, argNumber(p[0]))),
      sepStyle: argNumber(p[1]),
      prepend: argBool(p[2]),
    }
  }
  if ((a = callArgs(script, 'AFNumber_Format')) != null || (a = callArgs(script, 'AFNumber_Keystroke')) != null) {
    const p = splitArgs(a)
    return {
      kind: 'number',
      decimals: Math.max(0, Math.min(10, argNumber(p[0]))),
      sepStyle: argNumber(p[1]),
      negStyle: argNumber(p[2]),
      currency: argString(p[4]),
      currencyPrepend: p[5] == null ? true : argBool(p[5]),
    }
  }
  if ((a = callArgs(script, 'AFSpecial_KeystrokeEx')) != null) {
    const mask = argString(splitArgs(a)[0])
    return mask ? { kind: 'mask', mask } : null
  }
  if ((a = callArgs(script, 'AFSpecial_Format')) != null || (a = callArgs(script, 'AFSpecial_Keystroke')) != null) {
    const psf = argNumber(splitArgs(a)[0], -1)
    return psf >= 0 && psf <= 3 ? { kind: 'special', psf } : null
  }
  return null
}

// AFRange_Validate(bGreaterThan, nGreaterThan, bLessThan, nLessThan) -> { min, max }.
export function parseRangeValidation(script) {
  const a = callArgs(script, 'AFRange_Validate')
  if (a == null) return null
  const p = splitArgs(a)
  const out = {}
  if (argBool(p[0])) out.min = argNumber(p[1])
  if (argBool(p[2])) out.max = argNumber(p[3])
  return 'min' in out || 'max' in out ? out : null
}

// pdf.js `actions` ({ Format: [script], Keystroke: [...], Validate: [...] }) ->
// { format, range } where either may be null. Format wins over Keystroke; the
// mask from AFSpecial_KeystrokeEx is only in the Keystroke action.
export function parseFieldRules(actions) {
  const first = (name) => (Array.isArray(actions?.[name]) ? actions[name][0] : actions?.[name])
  const format = parseFormatScript(first('Format')) || parseFormatScript(first('Keystroke'))
  const range = parseRangeValidation(first('Validate'))
  return { format, range }
}

// ─────────── Dates ───────────

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const DATE_TOKENS = ['yyyy', 'yy', 'mmmm', 'mmm', 'mm', 'm', 'dddd', 'ddd', 'dd', 'd', 'HH', 'H', 'hh', 'h', 'MM', 'M', 'ss', 's', 'tt', 't']

// "mm/dd/yyyy" -> [{ tok: 'mm' }, { lit: '/' }, ...]. Backslash escapes a character.
export function tokenizeDateFormat(fmt) {
  const out = []
  for (let i = 0; i < fmt.length; ) {
    if (fmt[i] === '\\' && i + 1 < fmt.length) {
      out.push({ lit: fmt[i + 1] })
      i += 2
      continue
    }
    const tok = DATE_TOKENS.find((t) => fmt.startsWith(t, i))
    if (tok) {
      out.push({ tok })
      i += tok.length
    } else {
      out.push({ lit: fmt[i] })
      i++
    }
  }
  return out
}

const pad = (n, w = 2) => String(n).padStart(w, '0')

export function formatDate(d, fmt) {
  const h12 = d.getHours() % 12 || 12
  const parts = {
    yyyy: () => pad(d.getFullYear(), 4),
    yy: () => pad(d.getFullYear() % 100),
    mmmm: () => MONTHS[d.getMonth()],
    mmm: () => MONTHS[d.getMonth()].slice(0, 3),
    mm: () => pad(d.getMonth() + 1),
    m: () => String(d.getMonth() + 1),
    dddd: () => DAYS[d.getDay()],
    ddd: () => DAYS[d.getDay()].slice(0, 3),
    dd: () => pad(d.getDate()),
    d: () => String(d.getDate()),
    HH: () => pad(d.getHours()),
    H: () => String(d.getHours()),
    hh: () => pad(h12),
    h: () => String(h12),
    MM: () => pad(d.getMinutes()),
    M: () => String(d.getMinutes()),
    ss: () => pad(d.getSeconds()),
    s: () => String(d.getSeconds()),
    tt: () => (d.getHours() < 12 ? 'am' : 'pm'),
    t: () => (d.getHours() < 12 ? 'a' : 'p'),
  }
  return tokenizeDateFormat(fmt)
    .map((p) => (p.tok ? parts[p.tok]() : p.lit))
    .join('')
}

function tokenRole(tok) {
  if (tok.startsWith('y')) return 'y'
  if (tok === 'mmmm' || tok === 'mmm' || tok === 'mm' || tok === 'm') return 'mo'
  if (tok === 'dd' || tok === 'd') return 'd'
  if (/^[Hh]/.test(tok)) return 'H'
  if (tok.startsWith('M')) return 'mi'
  if (tok.startsWith('s')) return 's'
  if (tok.startsWith('t')) return 't'
  return null // ddd / dddd (weekday) carry no information we need
}

function expandYear(y, digits) {
  if (digits <= 2) return y < 50 ? 2000 + y : 1900 + y
  return y
}

// Reads what the user typed, leniently, in the field's own order (so 03/04
// means March 4 for m/d and 3 April for d/m). Accepts month names, ISO
// yyyy-mm-dd, digits with no separators, a missing year (this year), and
// am/pm. Returns a Date, or null if it is not a real date / time.
export function parseDate(input, fmt, now = new Date()) {
  const text = String(input ?? '').trim()
  if (!text) return null
  const tokens = tokenizeDateFormat(fmt).filter((p) => p.tok)
  const roles = tokens.map((p) => ({ role: tokenRole(p.tok), tok: p.tok })).filter((r) => r.role && r.role !== 't')
  const has = (role) => roles.some((r) => r.role === role)
  const fields = {}

  // Month by name.
  let rest = text
  const word = /[A-Za-zÀ-ɏ]{3,}/g
  let w
  while ((w = word.exec(text))) {
    const name = w[0].toLowerCase()
    const idx = MONTHS.findIndex((m) => m.toLowerCase().startsWith(name) || name.startsWith(m.toLowerCase()))
    if (idx >= 0) {
      fields.mo = idx + 1
      rest = rest.replace(w[0], ' ')
      break
    }
  }
  // am / pm
  let meridiem = null
  const ap = /(\d)\s*([ap])\.?\s*(?:m\.?)?\s*$/i.exec(rest)
  if (ap) {
    meridiem = ap[2].toLowerCase()
    rest = rest.slice(0, ap.index + 1)
  }
  const weekdays = DAYS.map((d) => `${d.slice(0, 3)}(?:${d.slice(3)}|\\.)?`).join('|')
  const leftover = rest.replace(new RegExp(`\\b(?:${weekdays})\\b`, 'gi'), ' ').replace(/(\d)(?:st|nd|rd|th)\b/gi, '$1').replace(/\b(?:at|of|the)\b/gi, ' ')
  if (/[A-Za-z]/.test(leftover)) return null
  rest = leftover

  let nums = (rest.match(/\d+/g) || []).map((s) => ({ v: Number(s), len: s.length }))
  const wanted = roles.filter((r) => !(r.role === 'mo' && fields.mo))

  // "12142026" typed without separators: cut it by the format's widths.
  if (nums.length === 1 && nums[0].len > 2 && wanted.length > 1) {
    const digits = rest.match(/\d+/)[0]
    const widths = wanted.map((r) => (r.tok === 'yyyy' ? 4 : 2))
    const total = widths.reduce((a, b) => a + b, 0)
    if (digits.length === total || (digits.length === total - 2 && wanted.some((r) => r.tok === 'yyyy'))) {
      const yearShort = digits.length !== total
      nums = []
      let at = 0
      for (let i = 0; i < wanted.length; i++) {
        const width = wanted[i].tok === 'yyyy' && yearShort ? 2 : widths[i]
        const s = digits.slice(at, at + width)
        at += width
        nums.push({ v: Number(s), len: s.length })
      }
    }
  }

  // ISO order when the first number is clearly a year and the format does not start with one.
  let order = wanted
  if (nums.length >= 3 && nums[0].len === 4 && wanted[0]?.role !== 'y' && has('y') && has('d') && !fields.mo) {
    const time = wanted.filter((r) => ['H', 'mi', 's'].includes(r.role))
    order = [{ role: 'y', tok: 'yyyy' }, { role: 'mo', tok: 'mm' }, { role: 'd', tok: 'dd' }, ...time]
  }

  const dateRoles = order.filter((r) => ['y', 'mo', 'd'].includes(r.role))
  const timeRoles = order.filter((r) => ['H', 'mi', 's'].includes(r.role))
  const dateNums = nums.slice(0, dateRoles.length)
  const timeNums = nums.slice(dateRoles.length)
  if (timeNums.length > timeRoles.length) return null
  // Fewer numbers than date parts: the year may be left off.
  const needed = dateRoles.filter((r) => r.role !== 'y').length
  if (dateNums.length < needed) return null
  let assign = dateRoles
  if (dateNums.length < dateRoles.length) assign = dateRoles.filter((r) => r.role !== 'y')
  if (dateNums.length < assign.length) return null
  assign.forEach((r, i) => {
    fields[r.role] = dateNums[i].v
    if (r.role === 'y') fields.yLen = dateNums[i].len
  })
  timeRoles.forEach((r, i) => {
    if (timeNums[i]) fields[r.role] = timeNums[i].v
  })

  const year = fields.y == null ? now.getFullYear() : expandYear(fields.y, fields.yLen)
  if (fields.yLen === 3) return null
  const month = fields.mo ?? (has('mo') ? null : 1)
  const day = fields.d ?? (has('d') ? null : 1)
  if (month == null || day == null) return null
  let hour = fields.H ?? 0
  const minute = fields.mi ?? 0
  const second = fields.s ?? 0
  if (meridiem) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (meridiem === 'p' ? 12 : 0)
  }
  if (hour > 23 || minute > 59 || second > 59) return null
  const d = new Date(year, month - 1, day, hour, minute, second)
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null
  return d
}

// ─────────── Numbers ───────────

// sepStyle 0: 1,234.56   1: 1234.56   2: 1.234,56   3: 1234,56   4: 1'234.56
const SEPARATORS = [
  { group: ',', dec: '.' },
  { group: '', dec: '.' },
  { group: '.', dec: ',' },
  { group: '', dec: ',' },
  { group: "'", dec: '.' },
]

function separators(sepStyle) {
  return SEPARATORS[sepStyle] || SEPARATORS[0]
}

// Reads a number typed or shown in the field's style ("$1,234.50", "(12)",
// "15%", "1.234,5"). Returns null when there are no digits.
export function parseNumber(input, sepStyle = 0) {
  if (typeof input === 'number') return Number.isFinite(input) ? input : null
  let s = String(input ?? '').trim()
  if (!/\d/.test(s)) return null
  const { dec } = separators(sepStyle)
  const negative = /\(.*\d.*\)/.test(s) || /^[^\d]*-/.test(s) || /\d\s*-$/.test(s)
  s = s.replace(/[^\d.,]/g, '')
  if (dec === ',') {
    // A lone point with one or two digits after it was meant as the decimal mark.
    if (!s.includes(',') && /^\d*\.\d{1,2}$/.test(s)) s = s.replace('.', ',')
    s = s.replace(/\./g, '').replace(',', '.').replace(/,/g, '')
  }
  else {
    // Only one decimal point: in a "1,234.5" style a lone comma followed by
    // three digits is a group separator, otherwise treat it as the decimal mark.
    if (!s.includes('.') && /,\d{1,2}$/.test(s)) s = s.replace(/,(\d{1,2})$/, '.$1')
    s = s.replace(/,/g, '')
    const firstDot = s.indexOf('.')
    if (firstDot >= 0) s = s.slice(0, firstDot + 1) + s.slice(firstDot + 1).replace(/\./g, '')
  }
  const n = parseFloat(s)
  if (!Number.isFinite(n)) return null
  return negative ? -n : n
}

function groupDigits(intPart, group) {
  if (!group) return intPart
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, group)
}

function plainNumber(n, decimals, sepStyle) {
  const { group, dec } = separators(sepStyle)
  const [i, f] = Math.abs(n).toFixed(decimals).split('.')
  return groupDigits(i, group) + (f ? dec + f : '')
}

// n -> text for an AFNumber_Format spec. Red styles (1, 3) keep the minus /
// parentheses so the sign is not lost when the value is read back.
export function formatNumber(n, spec) {
  const body = plainNumber(n, spec.decimals ?? 2, spec.sepStyle ?? 0)
  const cur = spec.currency || ''
  const withCur = cur ? (spec.currencyPrepend === false ? body + cur : cur + body) : body
  if (n >= 0 || Number(Math.abs(n).toFixed(spec.decimals ?? 2)) === 0) return withCur
  if (spec.negStyle === 2 || spec.negStyle === 3) return `(${withCur})`
  return '-' + withCur
}

export function formatPercent(fraction, spec) {
  const body = plainNumber(fraction * 100, spec.decimals ?? 2, spec.sepStyle ?? 0)
  const sign = fraction < 0 && Number((Math.abs(fraction) * 100).toFixed(spec.decimals ?? 2)) !== 0 ? '-' : ''
  return spec.prepend ? `${sign}%${body}` : `${sign}${body}%`
}

// The number a field's value stands for, for calculations and range checks.
// A percent field stores the fraction ("15.00%" is 0.15), as Acrobat does.
export function numericValue(value, spec) {
  if (spec?.kind === 'percent') {
    const n = parseNumber(value, spec.sepStyle)
    if (n == null) return null
    return /%/.test(String(value)) ? n / 100 : n
  }
  if (spec?.kind === 'date' || spec?.kind === 'special' || spec?.kind === 'mask') return null
  return parseNumber(value, spec?.sepStyle ?? 0)
}

// ─────────── Special formats ───────────

const SPECIAL = [
  { name: 'ZIP code', digits: [5], out: (d) => d },
  { name: 'ZIP+4 code', digits: [9], out: (d) => `${d.slice(0, 5)}-${d.slice(5)}` },
  {
    name: 'phone number',
    digits: [10, 7],
    out: (d) => (d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : `${d.slice(0, 3)}-${d.slice(3)}`),
  },
  { name: 'Social Security number', digits: [9], out: (d) => `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` },
]

const MASK_SLOTS = { 9: /\d/, A: /[A-Za-z]/, O: /[A-Za-z0-9]/, X: /[\s\S]/ }

// AFSpecial_KeystrokeEx mask: 9 digit, A letter, O letter or digit, X any;
// other characters are literal and are inserted for the user.
export function applyMask(input, mask) {
  const literals = new Set([...mask].filter((c) => !MASK_SLOTS[c]))
  const chars = [...String(input)].filter((c) => !literals.has(c) && !/\s/.test(c))
  const slots = [...mask].filter((c) => MASK_SLOTS[c]).length
  if (chars.length !== slots) return null
  let out = ''
  let i = 0
  for (const m of mask) {
    if (!MASK_SLOTS[m]) {
      out += m
      continue
    }
    if (!MASK_SLOTS[m].test(chars[i])) return null
    out += chars[i++]
  }
  return out
}

// ─────────── Commit ───────────

function describeRange(range) {
  if ('min' in range && 'max' in range) return `between ${range.min} and ${range.max}`
  if ('min' in range) return `${range.min} or more`
  return `${range.max} or less`
}

// What to store when the user finishes editing a text field (blur / Enter).
// Returns { ok: true, value } with the value reformatted to the field's
// format, or { ok: false, message } when Acrobat would reject it. An empty
// entry is always accepted (required fields are flagged separately).
export function commitFieldValue(rules, input, now = new Date()) {
  const format = rules?.format || null
  const range = rules?.range || null
  const raw = String(input ?? '')
  if (raw.trim() === '') return { ok: true, value: '' }
  let value = raw
  let number = null
  if (format?.kind === 'date') {
    const d = parseDate(raw, format.format, now)
    if (!d) return { ok: false, message: `"${raw.trim()}" isn't a valid date or time. This field uses the format ${format.format}.` }
    value = formatDate(d, format.format)
  } else if (format?.kind === 'number') {
    number = parseNumber(raw, format.sepStyle)
    if (number == null) return { ok: false, message: `"${raw.trim()}" isn't a number.` }
    number = Number(number.toFixed(format.decimals))
    value = formatNumber(number, format)
  } else if (format?.kind === 'percent') {
    number = numericValue(raw, format)
    if (number == null) return { ok: false, message: `"${raw.trim()}" isn't a number.` }
    value = formatPercent(number, format)
  } else if (format?.kind === 'special') {
    const sp = SPECIAL[format.psf]
    const digits = raw.replace(/\D/g, '')
    if (!sp.digits.includes(digits.length) || /[A-Za-z]/.test(raw)) {
      return { ok: false, message: `"${raw.trim()}" isn't a valid ${sp.name}.` }
    }
    value = sp.out(digits)
  } else if (format?.kind === 'mask') {
    const masked = applyMask(raw, format.mask)
    if (masked == null) return { ok: false, message: `"${raw.trim()}" doesn't match the format ${format.mask}.` }
    value = masked
  }
  if (range) {
    if (number == null) number = parseNumber(raw)
    if (number == null) return { ok: false, message: `"${raw.trim()}" isn't a number.` }
    if (('min' in range && number < range.min) || ('max' in range && number > range.max)) {
      return { ok: false, message: `The value must be ${describeRange(range)}.` }
    }
  }
  return { ok: true, value }
}

// How a value from the PDF should look in the widget before it is edited
// ("1234.5" in a currency field shows as "$1,234.50"). Display only.
export function displayValue(rules, value) {
  if (!rules?.format || value == null || value === '' || Array.isArray(value)) return value
  const r = commitFieldValue({ format: rules.format }, value)
  return r.ok ? r.value : value
}

// Whether typing `text` into the field is allowed (AFNumber_Keystroke and the
// special formats refuse letters as they are typed). Pasted text is checked on commit.
export function keystrokeAllowed(rules, text) {
  const kind = rules?.format?.kind
  if (!kind || text == null || text === '') return true
  if (kind === 'number') return /^[\d.,'\-\s()]+$/.test(text) || text === (rules.format.currency || null)
  if (kind === 'percent') return /^[\d.,'\-\s%]+$/.test(text)
  if (kind === 'special') return /^[\d\-\s().]+$/.test(text)
  return true
}

// ─────────── Date picker support ───────────

// Whether a date format has a calendar date in it (not a time-only format).
export function formatHasDate(fmt) {
  return tokenizeDateFormat(String(fmt || '')).some((p) => p.tok && ['y', 'mo', 'd'].includes(tokenRole(p.tok)))
}

// Date <-> the yyyy-mm-dd value of an <input type="date">.
export function toIsoDate(d) {
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// Picks `iso` (yyyy-mm-dd) in a field with `fmt`. The time of day comes from
// `current` (the field's present value) when it has one. Returns the text to store.
export function pickedDateValue(iso, fmt, current, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''))
  if (!m) return null
  const prev = current ? parseDate(current, fmt, now) : null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), prev?.getHours() ?? 0, prev?.getMinutes() ?? 0, prev?.getSeconds() ?? 0)
  return formatDate(d, fmt)
}
