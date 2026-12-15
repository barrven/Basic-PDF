// Removing glyphs from a page's content stream, so that edited text is really
// gone from the saved file (not only painted over): it can't be selected,
// copied, searched or extracted afterwards.
//
// The page's content is tokenized and run through a small interpreter that
// tracks just enough graphics and text state (CTM, text matrices, font, size,
// spacing, scaling, rise) to know where every glyph lands in user space. A
// glyph whose centre falls inside one of the given boxes is removed; the show
// operator it belonged to is rewritten as a TJ array in which the removed
// glyph becomes a kerning offset of exactly its own advance, so every glyph
// after it on the line stays where it was. Operators with no removed glyphs are
// copied byte for byte.
//
// Not handled (those glyphs are left alone, and the caller paints over them):
// text inside form XObjects, Type3 fonts, Type0 fonts with CMaps other than
// the 2-byte Identity / UCS2 / UTF16 ones, vertical writing, and simple fonts
// with no /Widths that are not one of the standard 14.
import {
  PDFName, PDFArray, PDFDict, PDFNumber, PDFRawStream, PDFContentStream,
  StandardFontEmbedder, decodePDFRawStream,
} from '../node_modules/pdf-lib/dist/pdf-lib.esm.js'

// ─────────── Matrices (PDF row-vector convention) ───────────

export function mul(m1, m2) {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ]
}

function apply(m, x, y) {
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]]
}

const IDENTITY = [1, 0, 0, 1, 0, 0]

// ─────────── Tokenizer ───────────

const WS = new Set([0, 9, 10, 12, 13, 32])
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25])

function isRegular(c) {
  return c !== undefined && !WS.has(c) && !DELIM.has(c)
}

function hexVal(c) {
  if (c >= 0x30 && c <= 0x39) return c - 0x30
  if (c >= 0x41 && c <= 0x46) return c - 0x37
  if (c >= 0x61 && c <= 0x66) return c - 0x57
  return -1
}

class Lexer {
  constructor(bytes) {
    this.b = bytes
    this.pos = 0
  }

  skipSpace() {
    const b = this.b
    while (this.pos < b.length) {
      const c = b[this.pos]
      if (WS.has(c)) this.pos++
      else if (c === 0x25) { // % comment to end of line
        while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++
      } else break
    }
  }

  // Next token: { kind, value, start, end } or null at the end.
  // kind: num | str | name | kw | '[' | ']' | '<<' | '>>' | '{' | '}'
  next() {
    this.skipSpace()
    const b = this.b
    if (this.pos >= b.length) return null
    const start = this.pos
    const c = b[this.pos]
    if (c === 0x28) return { kind: 'str', value: this.literal(), start, end: this.pos }
    if (c === 0x3c) {
      if (b[this.pos + 1] === 0x3c) {
        this.pos += 2
        return { kind: '<<', start, end: this.pos }
      }
      return { kind: 'str', value: this.hex(), start, end: this.pos }
    }
    if (c === 0x3e && b[this.pos + 1] === 0x3e) {
      this.pos += 2
      return { kind: '>>', start, end: this.pos }
    }
    if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) {
      this.pos++
      return { kind: String.fromCharCode(c), start, end: this.pos }
    }
    if (c === 0x2f) {
      this.pos++
      let s = ''
      while (isRegular(b[this.pos])) {
        if (b[this.pos] === 0x23 && hexVal(b[this.pos + 1]) >= 0 && hexVal(b[this.pos + 2]) >= 0) {
          s += String.fromCharCode(hexVal(b[this.pos + 1]) * 16 + hexVal(b[this.pos + 2]))
          this.pos += 3
        } else {
          s += String.fromCharCode(b[this.pos++])
        }
      }
      return { kind: 'name', value: s, start, end: this.pos }
    }
    let s = ''
    while (isRegular(b[this.pos])) s += String.fromCharCode(b[this.pos++])
    if (!s) {
      // Stray delimiter such as ')' or '>': skip it.
      this.pos++
      return this.next()
    }
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return { kind: 'num', value: parseFloat(s), start, end: this.pos }
    return { kind: 'kw', value: s, start, end: this.pos }
  }

  literal() {
    const b = this.b
    this.pos++ // (
    const out = []
    let depth = 1
    while (this.pos < b.length) {
      const c = b[this.pos++]
      if (c === 0x5c) { // backslash
        const n = b[this.pos++]
        if (n === 0x6e) out.push(10)
        else if (n === 0x72) out.push(13)
        else if (n === 0x74) out.push(9)
        else if (n === 0x62) out.push(8)
        else if (n === 0x66) out.push(12)
        else if (n === 0x0d) { if (b[this.pos] === 0x0a) this.pos++ } // line continuation
        else if (n === 0x0a) { /* line continuation */ }
        else if (n >= 0x30 && n <= 0x37) {
          let v = n - 0x30
          for (let k = 0; k < 2 && b[this.pos] >= 0x30 && b[this.pos] <= 0x37; k++) v = v * 8 + (b[this.pos++] - 0x30)
          out.push(v & 255)
        } else if (n !== undefined) out.push(n)
      } else if (c === 0x28) {
        depth++
        out.push(c)
      } else if (c === 0x29) {
        depth--
        if (depth === 0) break
        out.push(c)
      } else {
        out.push(c)
      }
    }
    return Uint8Array.from(out)
  }

  hex() {
    const b = this.b
    this.pos++ // <
    const digits = []
    while (this.pos < b.length && b[this.pos] !== 0x3e) {
      const v = hexVal(b[this.pos++])
      if (v >= 0) digits.push(v)
    }
    this.pos++ // >
    if (digits.length % 2) digits.push(0)
    const out = new Uint8Array(digits.length / 2)
    for (let i = 0; i < out.length; i++) out[i] = digits[2 * i] * 16 + digits[2 * i + 1]
    return out
  }

  // After the ID keyword of an inline image: skip its binary data up to EI.
  skipInlineImageData() {
    const b = this.b
    this.pos++ // the single whitespace after ID
    for (let i = this.pos; i < b.length - 1; i++) {
      if (b[i] === 0x45 && b[i + 1] === 0x49 && (i === 0 || WS.has(b[i - 1])) &&
        (i + 2 >= b.length || WS.has(b[i + 2]) || DELIM.has(b[i + 2]))) {
        this.pos = i + 2
        return
      }
    }
    this.pos = b.length
  }
}

// Content bytes → [{ op, operands, start, end }]. Operands are numbers,
// Uint8Array (strings), { name }, arrays, or plain objects (dictionaries).
export function parseContent(bytes) {
  const lex = new Lexer(bytes)
  const ops = []
  const stack = [] // open arrays / dicts: { kind, items }
  let operands = []
  let opStart = -1
  const push = (v, tokStart) => {
    if (stack.length) stack[stack.length - 1].items.push(v)
    else {
      if (opStart < 0) opStart = tokStart
      operands.push(v)
    }
  }
  for (;;) {
    const t = lex.next()
    if (!t) break
    switch (t.kind) {
      case 'num':
      case 'str':
        push(t.value, t.start)
        break
      case 'name':
        push({ name: t.value }, t.start)
        break
      case '[':
      case '<<':
      case '{':
        if (!stack.length && opStart < 0) opStart = t.start
        stack.push({ kind: t.kind, items: [] })
        break
      case ']':
      case '>>':
      case '}': {
        const open = stack.pop()
        if (!open) break
        let v = open.items
        if (open.kind === '<<') {
          v = {}
          for (let i = 0; i + 1 < open.items.length; i += 2) {
            const k = open.items[i]
            if (k && k.name) v[k.name] = open.items[i + 1]
          }
        }
        push(v, t.start)
        break
      }
      case 'kw': {
        if (t.value === 'true' || t.value === 'false') { push(t.value === 'true', t.start); break }
        if (t.value === 'null') { push(null, t.start); break }
        if (stack.length) { stack[stack.length - 1].items.push({ kw: t.value }); break }
        const start = opStart < 0 ? t.start : opStart
        if (t.value === 'BI') {
          // Inline image: key/value pairs, ID, binary data, EI. Kept as one op.
          for (;;) {
            const k = lex.next()
            if (!k) break
            if (k.kind === 'kw' && k.value === 'ID') {
              lex.skipInlineImageData()
              break
            }
          }
          ops.push({ op: 'BI', operands: [], start, end: lex.pos })
        } else {
          ops.push({ op: t.value, operands, start, end: t.end })
        }
        operands = []
        opStart = -1
        break
      }
    }
  }
  return ops
}

// ─────────── Fonts ───────────

const STANDARD_ALIASES = {
  Helvetica: 'Helvetica', 'Helvetica-Bold': 'Helvetica-Bold', 'Helvetica-Oblique': 'Helvetica-Oblique',
  'Helvetica-BoldOblique': 'Helvetica-BoldOblique',
  'Times-Roman': 'Times-Roman', 'Times-Bold': 'Times-Bold', 'Times-Italic': 'Times-Italic',
  'Times-BoldItalic': 'Times-BoldItalic',
  Courier: 'Courier', 'Courier-Bold': 'Courier-Bold', 'Courier-Oblique': 'Courier-Oblique',
  'Courier-BoldOblique': 'Courier-BoldOblique',
  Symbol: 'Symbol', ZapfDingbats: 'ZapfDingbats',
  Arial: 'Helvetica', ArialMT: 'Helvetica', 'Arial,Bold': 'Helvetica-Bold', 'Arial-BoldMT': 'Helvetica-Bold',
  TimesNewRoman: 'Times-Roman', TimesNewRomanPSMT: 'Times-Roman', 'TimesNewRoman,Bold': 'Times-Bold',
  'TimesNewRomanPS-BoldMT': 'Times-Bold', CourierNew: 'Courier', CourierNewPSMT: 'Courier',
}

// WinAnsi codes 0x80–0x9F that are not Latin-1.
const WIN_ANSI_HIGH = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018,
  0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc,
  0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
}

const embedders = new Map()
function standardEmbedder(name) {
  if (!embedders.has(name)) embedders.set(name, new StandardFontEmbedder(name))
  return embedders.get(name)
}

function standardWidth(stdName, code) {
  const emb = standardEmbedder(stdName)
  const cp = WIN_ANSI_HIGH[code] ?? code
  try {
    const glyph = emb.encoding.encodeUnicodeCodePoint(cp)
    return emb.widthOfGlyph(glyph.name)
  } catch {
    return emb.widthOfGlyph('space')
  }
}

function num(obj, fallback = 0) {
  return obj instanceof PDFNumber ? obj.asNumber() : fallback
}

function nameOf(obj) {
  return obj instanceof PDFName ? obj.decodeText() : null
}

// pdf-lib font dict → { twoByte, width(code) } in glyph units (1/1000 em), or
// null when glyph positions in this font can't be worked out.
export function fontInfo(fontDict) {
  if (!(fontDict instanceof PDFDict)) return null
  const subtype = nameOf(fontDict.lookup(PDFName.of('Subtype')))
  if (subtype === 'Type0') {
    const enc = nameOf(fontDict.lookup(PDFName.of('Encoding')))
    if (!enc || !/(^Identity|UCS2|UTF16)-H$/.test(enc)) return null
    const descendants = fontDict.lookup(PDFName.of('DescendantFonts'))
    const desc = descendants instanceof PDFArray ? descendants.lookup(0) : null
    if (!(desc instanceof PDFDict)) return null
    const dw = num(desc.lookup(PDFName.of('DW')), 1000)
    const widths = new Map()
    const w = desc.lookup(PDFName.of('W'))
    if (w instanceof PDFArray) {
      for (let i = 0; i < w.size();) {
        const first = num(w.lookup(i))
        const second = w.lookup(i + 1)
        if (second instanceof PDFArray) {
          for (let k = 0; k < second.size(); k++) widths.set(first + k, num(second.lookup(k)))
          i += 2
        } else {
          const last = num(second)
          const value = num(w.lookup(i + 2))
          for (let c = first; c <= last && c - first < 65536; c++) widths.set(c, value)
          i += 3
        }
      }
    }
    return { twoByte: true, width: (code) => widths.get(code) ?? dw }
  }
  if (subtype !== 'Type1' && subtype !== 'TrueType' && subtype !== 'MMType1') return null
  const widthsArr = fontDict.lookup(PDFName.of('Widths'))
  if (widthsArr instanceof PDFArray) {
    const firstChar = num(fontDict.lookup(PDFName.of('FirstChar')))
    const descriptor = fontDict.lookup(PDFName.of('FontDescriptor'))
    const missing = descriptor instanceof PDFDict ? num(descriptor.lookup(PDFName.of('MissingWidth'))) : 0
    const list = []
    for (let i = 0; i < widthsArr.size(); i++) list.push(num(widthsArr.lookup(i), missing))
    return {
      twoByte: false,
      width: (code) => {
        const i = code - firstChar
        return i >= 0 && i < list.length ? list[i] : missing
      },
    }
  }
  const base = (nameOf(fontDict.lookup(PDFName.of('BaseFont'))) || '').replace(/^[A-Z]{6}\+/, '')
  const std = STANDARD_ALIASES[base]
  if (!std) return null
  return { twoByte: false, width: (code) => standardWidth(std, code) }
}

// ─────────── Boxes ───────────

// A box is an oriented rectangle in user space: origin (o), unit direction
// along the baseline (u), unit direction up (v), and extents along each.
export function boxContains(box, x, y) {
  const dx = x - box.ox
  const dy = y - box.oy
  const a = dx * box.ux + dy * box.uy
  const b = dx * box.vx + dy * box.vy
  return a >= box.u0 && a <= box.u1 && b >= box.v0 && b <= box.v1
}

// ─────────── Serialization ───────────

function fmt(n) {
  if (!Number.isFinite(n)) return '0'
  const r = Math.round(n * 10000) / 10000
  return Object.is(r, -0) ? '0' : String(r)
}

function hexString(bytes) {
  let s = '<'
  for (const c of bytes) s += c.toString(16).padStart(2, '0')
  return s + '>'
}

function serializeTJ(elements) {
  const parts = elements.map((e) => (typeof e === 'number' ? fmt(e) : hexString(e)))
  return '[' + parts.join(' ') + '] TJ'
}

const latin1 = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0) & 255)

// ─────────── Interpreter ───────────

// Rewrites `bytes` (decoded page content), removing glyphs whose centre lies
// inside any of `boxes`. fonts: resource name → fontInfo() result (or null).
// Returns { bytes, removed } where removed[i] counts glyphs taken out by box i.
export function removeGlyphsInBoxes(bytes, boxes, fonts) {
  const ops = parseContent(bytes)
  const removed = boxes.map(() => 0)
  const replacements = [] // { start, end, text }

  let gs = { ctm: IDENTITY, font: null, size: 0, Tc: 0, Tw: 0, Th: 1, TL: 0, rise: 0 }
  const stack = []
  let Tm = IDENTITY
  let Tlm = IDENTITY
  let known = true // false after text in a font we can't measure, until repositioned

  const setLine = (m) => {
    Tlm = m
    Tm = m
    known = true
  }

  // One string or TJ array, in the current state. Returns the rewritten TJ
  // element list, or null when nothing was removed.
  function show(elements) {
    const info = gs.font ? fonts.get(gs.font) : null
    if (!info || !known || !(gs.size !== 0)) {
      known = false
      return null
    }
    const out = []
    let changed = false
    let pending = null // kept glyph bytes being collected
    const flush = () => {
      if (pending && pending.length) out.push(Uint8Array.from(pending))
      pending = null
    }
    const pushNumber = (n) => {
      flush()
      if (typeof out[out.length - 1] === 'number') out[out.length - 1] += n
      else out.push(n)
    }
    for (const el of elements) {
      if (typeof el === 'number') {
        Tm = mul([1, 0, 0, 1, (-el / 1000) * gs.size * gs.Th, 0], Tm)
        pushNumber(el)
        continue
      }
      if (!(el instanceof Uint8Array)) continue
      const step = info.twoByte ? 2 : 1
      for (let i = 0; i + step <= el.length; i += step) {
        const code = info.twoByte ? (el[i] << 8) | el[i + 1] : el[i]
        const w0 = info.width(code) || 0
        const spaceExtra = !info.twoByte && code === 32 ? gs.Tw : 0
        const advance = ((w0 / 1000) * gs.size + gs.Tc + spaceExtra) * gs.Th
        // Glyph centre: half its width along, about a third of the size up.
        const centre = apply(mul(Tm, gs.ctm), advance / 2, gs.rise + gs.size * 0.3)
        const hit = boxes.findIndex((box) => boxContains(box, centre[0], centre[1]))
        if (hit >= 0) {
          removed[hit]++
          changed = true
          pushNumber(-(w0 + ((gs.Tc + spaceExtra) * 1000) / gs.size))
        } else {
          pending ??= []
          for (let k = 0; k < step; k++) pending.push(el[i + k])
        }
        Tm = mul([1, 0, 0, 1, advance, 0], Tm)
      }
      flush()
    }
    return changed ? out : null
  }

  for (const o of ops) {
    const a = o.operands
    const n = (i) => (typeof a[i] === 'number' ? a[i] : 0)
    switch (o.op) {
      case 'q':
        stack.push(gs)
        gs = { ...gs }
        break
      case 'Q':
        if (stack.length) gs = stack.pop()
        break
      case 'cm':
        gs = { ...gs, ctm: mul([n(0), n(1), n(2), n(3), n(4), n(5)], gs.ctm) }
        break
      case 'BT':
        setLine(IDENTITY)
        break
      case 'Tc': gs.Tc = n(0); break
      case 'Tw': gs.Tw = n(0); break
      case 'Tz': gs.Th = n(0) / 100; break
      case 'TL': gs.TL = n(0); break
      case 'Ts': gs.rise = n(0); break
      case 'Tf':
        gs.font = a[0] && a[0].name != null ? a[0].name : null
        gs.size = n(1)
        break
      case 'Td':
        setLine(mul([1, 0, 0, 1, n(0), n(1)], Tlm))
        break
      case 'TD':
        gs.TL = -n(1)
        setLine(mul([1, 0, 0, 1, n(0), n(1)], Tlm))
        break
      case 'Tm':
        setLine([n(0), n(1), n(2), n(3), n(4), n(5)])
        break
      case 'T*':
        setLine(mul([1, 0, 0, 1, 0, -gs.TL], Tlm))
        break
      case 'Tj': {
        const r = show([a[0]])
        if (r) replacements.push({ start: o.start, end: o.end, text: serializeTJ(r) })
        break
      }
      case 'TJ': {
        const r = show(Array.isArray(a[0]) ? a[0] : [])
        if (r) replacements.push({ start: o.start, end: o.end, text: serializeTJ(r) })
        break
      }
      case "'": {
        setLine(mul([1, 0, 0, 1, 0, -gs.TL], Tlm))
        const r = show([a[0]])
        if (r) replacements.push({ start: o.start, end: o.end, text: 'T* ' + serializeTJ(r) })
        break
      }
      case '"': {
        gs.Tw = n(0)
        gs.Tc = n(1)
        setLine(mul([1, 0, 0, 1, 0, -gs.TL], Tlm))
        const r = show([a[2]])
        if (r) {
          replacements.push({ start: o.start, end: o.end, text: `${fmt(n(0))} Tw ${fmt(n(1))} Tc T* ${serializeTJ(r)}` })
        }
        break
      }
      default:
        break
    }
  }

  if (!replacements.length) return { bytes, removed }
  const chunks = []
  let at = 0
  let total = 0
  for (const r of replacements) {
    const head = bytes.subarray(at, r.start)
    const body = latin1(r.text)
    chunks.push(head, body)
    total += head.length + body.length
    at = r.end
  }
  const tail = bytes.subarray(at)
  chunks.push(tail)
  total += tail.length
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return { bytes: out, removed }
}

// ─────────── pdf-lib page ───────────

function streamBytes(stream) {
  if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode()
  if (stream instanceof PDFContentStream) return stream.getUnencodedContents()
  return null
}

// The page's content streams, decoded and joined, or null if any can't be read.
export function readPageContent(pdfPage) {
  const node = pdfPage.node
  const contents = node.Contents()
  if (!contents) return new Uint8Array(0)
  const streams = contents instanceof PDFArray
    ? Array.from({ length: contents.size() }, (_, i) => contents.lookup(i))
    : [contents]
  const parts = []
  for (const s of streams) {
    const b = streamBytes(s)
    if (!b) return null
    parts.push(b)
  }
  const total = parts.reduce((t, p) => t + p.length + 1, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
    out[off++] = 10 // streams are joined as if separated by whitespace
  }
  return out
}

function pageFonts(pdfPage) {
  const fonts = new Map()
  const resources = pdfPage.node.Resources()
  const fontDict = resources?.lookup(PDFName.of('Font'))
  if (!(fontDict instanceof PDFDict)) return fonts
  for (const [key] of fontDict.entries()) {
    let info = null
    try {
      info = fontInfo(fontDict.lookup(key))
    } catch {}
    fonts.set(key.decodeText(), info)
  }
  return fonts
}

// Removes the glyphs under `boxes` from a pdf-lib page (one already copied
// into the output document) and stores its content as one new stream. Call
// it before anything else draws on the page. Returns removed counts per box;
// all zeros when the page's content could not be read.
export function removeTextUnderBoxes(pdfPage, boxes) {
  const none = boxes.map(() => 0)
  if (!boxes.length) return none
  let content
  try {
    content = readPageContent(pdfPage)
  } catch (err) {
    console.error('could not read page content', err)
    return none
  }
  if (!content || !content.length) return none
  const { bytes, removed } = removeGlyphsInBoxes(content, boxes, pageFonts(pdfPage))
  if (!removed.some((c) => c > 0)) return removed
  const ctx = pdfPage.doc.context
  const stream = ctx.flateStream(bytes)
  pdfPage.node.set(PDFName.of('Contents'), ctx.register(stream))
  return removed
}
