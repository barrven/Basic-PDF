// Writing text edits into the saved PDF (pdf-lib) and onto redaction-flattened
// page images (canvas). See text-edit.js for the edit model.
import {
  pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize, setTextMatrix,
  showText, setFillingRgbColor, concatTransformationMatrix, rectangle, fill,
} from '../node_modules/pdf-lib/dist/pdf-lib.esm.js'
import { removeTextUnderBoxes } from './content-edit.js'
import { editBox, encodableText, measureText, parseHex, cssFontFor } from './text-edit.js'

function rgbOps(hex) {
  const [r, g, b] = parseHex(hex)
  return setFillingRgbColor(r / 255, g / 255, b / 255)
}

// Applies a page's edits to a page just copied into the output document:
// takes the original glyphs out of its content stream, paints the background
// colour over any line whose glyphs could not be taken out (text inside an
// XObject, an unsupported font, or a scanned image), then draws the new text.
// Must run before anything else draws on the page. fonts: shared cache of
// embedded standard fonts for the output document.
// Returns { removed, covered }: glyphs removed, and edits that needed a cover.
export async function applyTextEditsToPdfPage(newDoc, pdfPage, edits, fonts) {
  if (!edits.length) return { removed: 0, covered: 0 }
  const boxes = edits.map(editBox)
  const removed = removeTextUnderBoxes(pdfPage, boxes)
  const ops = []
  let covered = 0
  edits.forEach((edit, i) => {
    if (removed[i] > 0) return
    covered++
    const f = edit.frame
    const b = boxes[i]
    ops.push(
      pushGraphicsState(),
      rgbOps(edit.background || '#ffffff'),
      concatTransformationMatrix(f.ux, f.uy, f.vx, f.vy, f.ox, f.oy),
      rectangle(b.u0, b.v0, b.u1 - b.u0, b.v1 - b.v0),
      fill(),
      popGraphicsState(),
    )
  })
  for (const edit of edits) {
    const text = encodableText(edit.font, edit.text || '')
    if (!text.trim()) continue
    if (!fonts.has(edit.font)) fonts.set(edit.font, await newDoc.embedFont(edit.font))
    const font = fonts.get(edit.font)
    pdfPage.setFont(font)
    const f = edit.frame
    ops.push(
      pushGraphicsState(),
      beginText(),
      rgbOps(edit.color || '#000000'),
      setFontAndSize(pdfPage.fontKey, edit.size),
      setTextMatrix(f.ux, f.uy, f.vx, f.vy, f.ox, f.oy),
      showText(font.encodeText(text)),
      endText(),
      popGraphicsState(),
    )
  }
  if (ops.length) pdfPage.pushOperators(...ops)
  return { removed: removed.reduce((t, n) => t + n, 0), covered }
}

// Paints edits onto a canvas holding the page rendered with `viewportTransform`
// (pdf.js viewport.transform: user space → canvas pixels). Always covers the
// original line, since the canvas already shows it.
export function drawTextEditsOnCanvas(ctx, edits, viewportTransform) {
  const [a, b, c, d, e, f0] = viewportTransform
  for (const edit of edits) {
    const f = edit.frame
    const box = editBox(edit)
    // frame (u right, v up) → user → canvas, with v flipped so text draws upright.
    const m = [
      a * f.ux + c * f.uy, b * f.ux + d * f.uy,
      -(a * f.vx + c * f.vy), -(b * f.vx + d * f.vy),
      a * f.ox + c * f.oy + e, b * f.ox + d * f.oy + f0,
    ]
    ctx.save()
    ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5])
    ctx.fillStyle = edit.background || '#ffffff'
    ctx.fillRect(box.u0, -box.v1, box.u1 - box.u0, box.v1 - box.v0)
    const text = encodableText(edit.font, edit.text || '')
    if (text) {
      const css = cssFontFor(edit.font)
      ctx.font = `${css.style} ${css.weight} ${edit.size}px ${css.family}`
      ctx.fillStyle = edit.color || '#000000'
      ctx.textBaseline = 'alphabetic'
      const natural = ctx.measureText(text).width
      const target = measureText(edit.font, text) * edit.size
      if (natural > 0 && target > 0) ctx.scale(target / natural, 1)
      ctx.fillText(text, 0, 0)
    }
    ctx.restore()
  }
}
