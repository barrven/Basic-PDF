// Editing existing text: the model shared by the editor, the preview, find and
// the save path. No DOM here, so it runs under the test suite.
//
// A text edit replaces one line of a page's text (a run of pdf.js text items
// on the same baseline) with new text. It lives in appState.annotations as
//
//   { id, type: 'textedit', pageIndex, text, original, font, size, color,
//     background, frame: { ox, oy, ux, uy, vx, vy }, origWidth, ascent, descent }
//
// Geometry is in the source page's PDF user space, like pdf.js text items and
// OCR results, not in the visual space other annotations use, so it does not
// move when the page is rotated. frame is the line's baseline origin (ox, oy)
// with unit vectors along the baseline (u) and up (v). size is the font size
// in user units, origWidth the original line's length along u, ascent /
// descent fractions of size. font is a standard-14 font name (pdf-lib
// StandardFonts value): the new text is drawn in the closest of Helvetica,
// Times or Courier, since the document's own font is usually a subset without
// the glyphs the new text needs.
import { StandardFonts, StandardFontEmbedder } from '../node_modules/pdf-lib/dist/pdf-lib.esm.js'

export const TEXT_EDIT_TYPE = 'textedit'
export const EDIT_FONT_NAME = 'basic-pdf-edit'

export function isTextEdit(a) {
  return a?.type === TEXT_EDIT_TYPE
}

export function textEditsOn(annotations, pageIndex) {
  return (annotations || []).filter((a) => a.type === TEXT_EDIT_TYPE && a.pageIndex === pageIndex)
}

// ─────────── Fonts ───────────

const FAMILIES = {
  sans: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
  serif: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
  mono: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
}

// The standard font closest to a pdf.js font: name is the PDF's font name
// (e.g. "ABCDEF+TimesNewRomanPS-BoldMT"), family pdf.js' generic fallback
// ('serif', 'sans-serif', 'monospace'); bold / italic from pdf.js when known.
export function pickStandardFont({ name = '', family = '', bold, italic } = {}) {
  const n = String(name).replace(/^[A-Z]{6}\+/, '')
  let kind = 'sans'
  if (/courier|mono|consol|menlo|typewriter|lucidaconsole/i.test(n) || /monospace/i.test(family)) kind = 'mono'
  else if (/times|serif(?!.*sans)|georgia|garamond|cambria|minion|palatino|book|roman|caslon|baskerville/i.test(n) &&
    !/sans/i.test(n)) kind = 'serif'
  else if (!n && /^serif/i.test(family)) kind = 'serif'
  const isBold = bold ?? /bold|black|heavy|semibold|demi/i.test(n)
  const isItalic = italic ?? /italic|oblique/i.test(n)
  return FAMILIES[kind][(isBold ? 1 : 0) + (isItalic ? 2 : 0)]
}

// CSS for showing a standard font in the preview and the editor.
export function cssFontFor(font) {
  const f = String(font || '')
  const family = f.startsWith('Times') ? '"Times New Roman", Times, serif'
    : f.startsWith('Courier') ? '"Courier New", Courier, monospace'
      : 'Helvetica, Arial, sans-serif'
  return {
    family,
    weight: /Bold/.test(f) ? '700' : '400',
    style: /Oblique|Italic/.test(f) ? 'italic' : 'normal',
    generic: f.startsWith('Times') ? 'serif' : f.startsWith('Courier') ? 'monospace' : 'sans-serif',
  }
}

const embedders = new Map()
function embedder(font) {
  const name = Object.values(StandardFonts).includes(font) ? font : StandardFonts.Helvetica
  if (!embedders.has(name)) embedders.set(name, new StandardFontEmbedder(name))
  return embedders.get(name)
}

// Text with every character the standard font can't encode replaced by '?'.
export function encodableText(font, text) {
  const supported = new Set(embedder(font).encoding.supportedCodePoints)
  let out = ''
  for (const ch of String(text ?? '')) out += supported.has(ch.codePointAt(0)) ? ch : '?'
  return out
}

// Advance width of text at size 1, as Tj draws it (no kerning).
export function measureText(font, text) {
  const emb = embedder(font)
  let w = 0
  for (const ch of encodableText(font, text)) {
    const glyph = emb.encoding.encodeUnicodeCodePoint(ch.codePointAt(0))
    w += emb.widthOfGlyph(glyph.name)
  }
  return w / 1000
}

// ─────────── Geometry ───────────

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v))
}

// A pdf.js text item's baseline frame in user space.
export function itemFrame(item, styles = {}) {
  const t = item.transform
  const along = Math.hypot(t[0], t[1])
  const size = Math.hypot(t[2], t[3])
  if (!(along > 0) || !(size > 0)) return null
  const st = styles[item.fontName] || {}
  return {
    ox: t[4],
    oy: t[5],
    ux: t[0] / along,
    uy: t[1] / along,
    vx: t[2] / size,
    vy: t[3] / size,
    size,
    width: item.width || 0,
    ascent: clamp(Number.isFinite(st.ascent) ? st.ascent : 0.8, 0.6, 1.05),
    descent: clamp(Number.isFinite(st.descent) ? st.descent : -0.2, -0.4, -0.1),
  }
}

// Local (u along the baseline, v up) → user space.
export function frameToUser(f, u, v) {
  return [f.ox + u * f.ux + v * f.vx, f.oy + u * f.uy + v * f.vy]
}

export function userToFrame(f, x, y) {
  const dx = x - f.ox
  const dy = y - f.oy
  return [dx * f.ux + dy * f.uy, dx * f.vx + dy * f.vy]
}

// The area an edit takes over: the original line, from descent to ascent,
// with a small margin along the baseline. Shape matches content-edit.js.
export function editBox(edit) {
  const f = edit.frame
  const pad = edit.size * 0.05
  return {
    ox: f.ox, oy: f.oy, ux: f.ux, uy: f.uy, vx: f.vx, vy: f.vy,
    u0: -pad,
    u1: edit.origWidth + pad,
    v0: (edit.descent - 0.06) * edit.size,
    v1: edit.ascent * edit.size,
  }
}

function inBox(box, x, y) {
  const dx = x - box.ox
  const dy = y - box.oy
  const a = dx * box.ux + dy * box.uy
  const b = dx * box.vx + dy * box.vy
  return a >= box.u0 && a <= box.u1 && b >= box.v0 && b <= box.v1
}

function itemCentre(item, styles) {
  const f = itemFrame(item, styles)
  if (!f) return null
  return frameToUser(f, f.width / 2, f.size * 0.3)
}

// The index of the text item under a user-space point, or -1.
export function itemAtPoint(items, styles, x, y) {
  let best = -1
  let bestArea = Infinity
  items.forEach((item, i) => {
    if (!item?.transform || typeof item.str !== 'string' || !item.str.trim()) return
    const f = itemFrame(item, styles)
    if (!f || !(f.width > 0)) return
    const [u, v] = userToFrame(f, x, y)
    const slack = f.size * 0.1
    if (u < -slack || u > f.width + slack || v < f.descent * f.size - slack || v > f.ascent * f.size + slack) return
    const area = f.width * f.size
    if (area < bestArea) {
      bestArea = area
      best = i
    }
  })
  return best
}

// Indices of the items on the same line as items[index], left to right: same
// direction and size, same baseline, and no gap wider than about an em.
export function lineItemIndices(items, styles, index) {
  const base = itemFrame(items[index], styles)
  if (!base) return [index]
  const cands = []
  items.forEach((item, i) => {
    if (!item?.transform || typeof item.str !== 'string' || item.str === '') return
    const f = i === index ? base : itemFrame(item, styles)
    if (!f) return
    if (f.ux * base.ux + f.uy * base.uy < 0.999) return
    if (Math.abs(f.size / base.size - 1) > 0.35) return
    const [a, off] = userToFrame(base, f.ox, f.oy)
    if (Math.abs(off) > base.size * 0.25) return
    cands.push({ i, a, end: a + f.width })
  })
  cands.sort((p, q) => p.a - q.a)
  const at = cands.findIndex((c) => c.i === index)
  if (at < 0) return [index]
  const maxGap = base.size * 1.2
  let lo = at
  let hi = at
  let right = cands[at].end
  while (hi + 1 < cands.length && cands[hi + 1].a - right <= maxGap) {
    hi++
    right = Math.max(right, cands[hi].end)
  }
  let left = cands[at].a
  while (lo - 1 >= 0 && left - cands[lo - 1].end <= maxGap) {
    lo--
    left = Math.min(left, cands[lo].a)
  }
  return cands.slice(lo, hi + 1).map((c) => c.i)
}

// A new edit's geometry and original text from the items of one line.
export function lineGeometry(items, styles, indices) {
  const base = itemFrame(items[indices[0]], styles)
  if (!base) return null
  let start = Infinity
  let end = -Infinity
  let text = ''
  let prevEnd = null
  for (const i of indices) {
    const f = itemFrame(items[i], styles)
    if (!f) continue
    const [a] = userToFrame(base, f.ox, f.oy)
    const str = items[i].str
    if (prevEnd != null && a - prevEnd > base.size * 0.15 && !/\s$/.test(text) && !/^\s/.test(str)) text += ' '
    text += str
    start = Math.min(start, a)
    end = Math.max(end, a + f.width)
    prevEnd = a + f.width
  }
  if (!(end > start)) return null
  const [ox, oy] = frameToUser(base, start, 0)
  return {
    original: text.trim(),
    size: base.size,
    origWidth: end - start,
    ascent: base.ascent,
    descent: base.descent,
    frame: { ox, oy, ux: base.ux, uy: base.uy, vx: base.vx, vy: base.vy },
  }
}

// ─────────── Text content with edits applied ───────────

// The pdf.js item an edit's new text becomes, for the text layer and find.
export function editTextItem(edit) {
  const f = edit.frame
  const s = edit.size
  return {
    str: edit.text,
    dir: 'ltr',
    width: measureText(edit.font, edit.text) * s,
    height: s,
    transform: [f.ux * s, f.uy * s, f.vx * s, f.vy * s, f.ox, f.oy],
    fontName: EDIT_FONT_NAME + ':' + edit.font,
    hasEOL: true,
    editId: edit.id,
  }
}

// A page's text as it reads after its edits: items under an edit are dropped,
// and (unless replacements is false) each edit's new text is added.
export function applyTextEdits(content, edits, { replacements = true } = {}) {
  if (!edits?.length || !content) return content
  const styles = { ...(content.styles || {}) }
  const boxes = edits.map(editBox)
  const items = (content.items || []).filter((item) => {
    if (!item?.transform || typeof item.str !== 'string') return true
    const c = itemCentre(item, content.styles || {})
    return !c || !boxes.some((b) => inBox(b, c[0], c[1]))
  })
  if (replacements) {
    for (const edit of edits) {
      if (!edit.text) continue
      const key = EDIT_FONT_NAME + ':' + edit.font
      styles[key] ??= { fontFamily: cssFontFor(edit.font).generic, ascent: 0.75, descent: -0.25, vertical: false }
      items.push(editTextItem(edit))
    }
  }
  return { ...content, items, styles }
}

// ─────────── Colours ───────────

export function hexColor([r, g, b]) {
  return '#' + [r, g, b].map((c) => clamp(Math.round(c), 0, 255).toString(16).padStart(2, '0')).join('')
}

export function parseHex(hex, fallback = [0, 0, 0]) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '')
  if (!m) return fallback
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

// Background and text colour of a line from its pixels (RGBA, row-major).
// ring: pixels just outside the line's box; inside: pixels within it. The
// background is the ring's most common colour; the text colour is the mean
// of the inside pixels furthest from it (anti-aliased edges left out).
export function sampleColors(ring, inside) {
  const counts = new Map()
  for (let i = 0; i + 3 < ring.length; i += 4) {
    const key = ((ring[i] >> 3) << 10) | ((ring[i + 1] >> 3) << 5) | (ring[i + 2] >> 3)
    const c = counts.get(key)
    if (c) {
      c.n++
      c.r += ring[i]; c.g += ring[i + 1]; c.b += ring[i + 2]
    } else counts.set(key, { n: 1, r: ring[i], g: ring[i + 1], b: ring[i + 2] })
  }
  let bg = [255, 255, 255]
  let most = 0
  for (const c of counts.values()) {
    if (c.n > most) {
      most = c.n
      bg = [c.r / c.n, c.g / c.n, c.b / c.n]
    }
  }
  let maxD = 0
  const dist = []
  for (let i = 0; i + 3 < inside.length; i += 4) {
    const d = Math.hypot(inside[i] - bg[0], inside[i + 1] - bg[1], inside[i + 2] - bg[2])
    dist.push(d)
    if (d > maxD) maxD = d
  }
  let ink = bg[0] + bg[1] + bg[2] > 382 ? [0, 0, 0] : [255, 255, 255]
  if (maxD >= 40) {
    let n = 0
    const sum = [0, 0, 0]
    for (let k = 0; k < dist.length; k++) {
      if (dist[k] < maxD * 0.7) continue
      sum[0] += inside[4 * k]; sum[1] += inside[4 * k + 1]; sum[2] += inside[4 * k + 2]
      n++
    }
    if (n) ink = sum.map((s) => s / n)
  }
  return { background: hexColor(bg), color: hexColor(ink) }
}
