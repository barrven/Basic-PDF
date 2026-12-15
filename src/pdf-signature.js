import {
  PDFName,
  PDFNumber,
  PDFArray,
  PDFDict,
  PDFRef,
  PDFHexString,
  PDFString,
  pushGraphicsState,
  popGraphicsState,
  concatTransformationMatrix,
  drawObject,
} from '../node_modules/pdf-lib/dist/pdf-lib.esm.js'
import { pointToUnrotated } from './markup-save.js'
import { normalizeRotation } from './state.js'

// Reserves a cryptographic signature in a pdf-lib document: a /Sig dictionary
// with a fixed-width /ByteRange and a zero-filled /Contents, plus an AcroForm
// signature field whose widget sits over the placed stamp. The Rust shell
// (signing.rs, sign_pdf) later fills both in. BYTE_RANGE_PLACEHOLDER must match
// the string it searches for.

// pdf-lib serializes arrays as "[ a b c ]"; the shell searches for this exact text.
export const BYTE_RANGE_PLACEHOLDER = '/ByteRange [ 0 1234567890 1234567890 1234567890 ]'
// Room for the CMS blob (signature + certificate chain), in bytes.
const CONTENTS_BYTES = 12288

// The save has to be a plain serialization: object streams would hide the
// placeholder from the byte-level patching.
export const SIGNED_SAVE_OPTIONS = { useObjectStreams: false }

// A field name no other field in the document uses (Signature1, Signature2, ...).
function unusedSignatureName(doc) {
  const used = new Set()
  for (const field of walkFields(doc)) used.add(field.name)
  for (let n = 1; ; n++) {
    if (!used.has(`Signature${n}`)) return `Signature${n}`
  }
}

// Appearance for the signature widget: the stamp image, upright on the page as
// it is displayed (the widget's Rect is in unrotated page space).
function stampAppearance(ctx, pdfPage, stamp, image) {
  const w = stamp.width
  const h = stamp.height
  const rotation = normalizeRotation(pdfPage.getRotation().angle)
  const matrix = {
    0: [1, 0, 0, 1, 0, 0],
    90: [0, 1, -1, 0, 0, 0],
    180: [-1, 0, 0, -1, 0, 0],
    270: [0, -1, 1, 0, 0, 0],
  }[rotation]
  const stream = ctx.formXObject(
    [
      pushGraphicsState(),
      concatTransformationMatrix(w, 0, 0, h, 0, 0),
      drawObject('Im0'),
      popGraphicsState(),
    ],
    {
      BBox: [0, 0, w, h],
      Matrix: matrix,
      Resources: { XObject: { Im0: image.ref } },
    },
  )
  return ctx.register(stream)
}

// meta: { name, reason, location }. options.appearanceImage: an embedded
// pdf-lib image to show in the signature widget itself (used by incremental
// saves, which must not touch the page's content). options.fieldName: the
// field's name instead of SignatureN. options.invisible: a zero-size widget and
// no stamp (an XFA form shows the signature in its own field, src/xfa-sign.js).
export function addSignaturePlaceholder(doc, pdfPage, stamp, meta = {}, options = {}) {
  const ctx = doc.context

  const info = {
    Type: 'Sig',
    Filter: 'Adobe.PPKLite',
    SubFilter: 'ETSI.CAdES.detached',
    ByteRange: [0, 1234567890, 1234567890, 1234567890],
    Contents: PDFHexString.of('0'.repeat(CONTENTS_BYTES * 2)),
    M: PDFString.fromDate(new Date()),
  }
  if (meta.name) info.Name = PDFHexString.fromText(meta.name)
  if (meta.reason) info.Reason = PDFHexString.fromText(meta.reason)
  if (meta.location) info.Location = PDFHexString.fromText(meta.location)
  const sigRef = ctx.register(ctx.obj(info))

  // The stamp's visual rectangle, as an axis-aligned box in unrotated page space.
  let rect = [0, 0, 0, 0]
  if (!options.invisible) {
    const corners = [
      pointToUnrotated(pdfPage, stamp.x, stamp.y),
      pointToUnrotated(pdfPage, stamp.x + stamp.width, stamp.y),
      pointToUnrotated(pdfPage, stamp.x, stamp.y + stamp.height),
      pointToUnrotated(pdfPage, stamp.x + stamp.width, stamp.y + stamp.height),
    ]
    const xs = corners.map((c) => c.x)
    const ys = corners.map((c) => c.y)
    rect = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  }
  const widgetRef = ctx.register(
    ctx.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      Rect: rect,
      V: sigRef,
      T: PDFHexString.fromText(options.fieldName || unusedSignatureName(doc)),
      F: 132, // print + locked
      P: pdfPage.ref,
    }),
  )
  if (options.appearanceImage && !options.invisible) {
    const widget = ctx.lookup(widgetRef, PDFDict)
    widget.set(PDFName.of('AP'), ctx.obj({ N: stampAppearance(ctx, pdfPage, stamp, options.appearanceImage) }))
  }
  pdfPage.node.addAnnot(widgetRef)

  let acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict)
  if (!acro) {
    acro = ctx.obj({ Fields: [] })
    doc.catalog.set(PDFName.of('AcroForm'), ctx.register(acro))
  }
  let fields = acro.lookupMaybe(PDFName.of('Fields'), PDFArray)
  if (!fields) {
    fields = ctx.obj([])
    acro.set(PDFName.of('Fields'), fields)
  }
  fields.push(widgetRef)
  acro.set(PDFName.of('SigFlags'), PDFNumber.of(3)) // signatures exist + append-only
}

// True when a loaded document already carries a signed /Sig dictionary.
export function documentHasSignature(doc) {
  const byteRange = PDFName.of('ByteRange')
  const contents = PDFName.of('Contents')
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.has(byteRange) && obj.has(contents)) return true
  }
  return false
}

// Every terminal field of the AcroForm: { name, dict, ref }.
function* walkFields(doc) {
  const acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict)
  const fields = acro?.lookupMaybe(PDFName.of('Fields'), PDFArray)
  if (!fields) return
  const seen = new Set()
  const stack = []
  for (let i = fields.size() - 1; i >= 0; i--) stack.push([fields.get(i), ''])
  while (stack.length) {
    const [ref, prefix] = stack.pop()
    const dict = ref instanceof PDFRef ? doc.context.lookup(ref) : ref
    if (!(dict instanceof PDFDict)) continue
    if (ref instanceof PDFRef) {
      if (seen.has(ref.tag)) continue
      seen.add(ref.tag)
    }
    const t = dict.lookup(PDFName.of('T'))
    const part = t instanceof PDFString || t instanceof PDFHexString ? t.decodeText() : ''
    const name = part ? (prefix ? `${prefix}.${part}` : part) : prefix
    const kids = dict.lookupMaybe(PDFName.of('Kids'), PDFArray)
    const kidFields = []
    if (kids) {
      for (let i = 0; i < kids.size(); i++) {
        const kid = kids.lookup(i)
        if (kid instanceof PDFDict && kid.has(PDFName.of('T'))) kidFields.push(kids.get(i))
      }
    }
    if (kidFields.length) {
      for (let i = kidFields.length - 1; i >= 0; i--) stack.push([kidFields[i], name])
    } else {
      yield { name, dict, ref: ref instanceof PDFRef ? ref : null }
    }
  }
}

function fieldType(dict) {
  // /FT is inheritable.
  for (let cur = dict, depth = 0; cur instanceof PDFDict && depth < 32; depth++) {
    const ft = cur.lookup(PDFName.of('FT'))
    if (ft instanceof PDFName) return ft.decodeText()
    cur = cur.lookup(PDFName.of('Parent'))
  }
  return null
}

function text(dict, key) {
  const v = dict.lookup(PDFName.of(key))
  if (v instanceof PDFString || v instanceof PDFHexString) {
    try { return v.decodeText() } catch { return '' }
  }
  return ''
}

function pdfDate(dict, key) {
  const v = dict.lookup(PDFName.of(key))
  if (!(v instanceof PDFString || v instanceof PDFHexString)) return null
  try {
    const d = v.decodeDate()
    return Number.isFinite(d.getTime()) ? d.getTime() : null
  } catch {
    return null
  }
}

// DocMDP permission (1: no changes, 2: form filling and signing, 3: also
// annotations) of the document's certification signature, or null.
function docMdpOf(sigDict) {
  const refs = sigDict.lookupMaybe(PDFName.of('Reference'), PDFArray)
  if (!refs) return null
  for (let i = 0; i < refs.size(); i++) {
    const r = refs.lookup(i)
    if (!(r instanceof PDFDict)) continue
    const method = r.lookup(PDFName.of('TransformMethod'))
    if (method !== PDFName.of('DocMDP')) continue
    const params = r.lookupMaybe(PDFName.of('TransformParams'), PDFDict)
    const p = params?.lookup(PDFName.of('P'))
    const n = p instanceof PDFNumber ? p.asNumber() : 2
    return [1, 2, 3].includes(n) ? n : 2
  }
  return null
}

// The document's signature fields. Signed ones carry their /ByteRange so the
// shell can check them against the original bytes.
//   { signatures: [{ fieldName, byteRange, name, reason, location, time,
//                    subFilter, certification }],
//     emptyFields: [names], docMdp: 1 | 2 | 3 | null }
export function readDocumentSignatures(doc) {
  const signatures = []
  const emptyFields = []
  let docMdp = null
  for (const field of walkFields(doc)) {
    if (fieldType(field.dict) !== 'Sig') continue
    const v = field.dict.lookup(PDFName.of('V'))
    if (!(v instanceof PDFDict)) {
      emptyFields.push(field.name)
      continue
    }
    const br = v.lookupMaybe(PDFName.of('ByteRange'), PDFArray)
    const byteRange = br ? br.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN)) : null
    const mdp = docMdpOf(v)
    if (mdp) docMdp = mdp
    const subFilter = v.lookup(PDFName.of('SubFilter'))
    signatures.push({
      fieldName: field.name,
      byteRange: byteRange && byteRange.length === 4 && byteRange.every(Number.isFinite) ? byteRange : null,
      name: text(v, 'Name'),
      reason: text(v, 'Reason'),
      location: text(v, 'Location'),
      time: pdfDate(v, 'M'),
      subFilter: subFilter instanceof PDFName ? subFilter.decodeText() : '',
      certification: mdp != null,
    })
  }
  // Order by where each signature ends: the first signer first.
  signatures.sort((a, b) => (a.byteRange?.[2] + a.byteRange?.[3] || 0) - (b.byteRange?.[2] + b.byteRange?.[3] || 0))
  return { signatures, emptyFields, docMdp }
}

// Used when a signed document is rebuilt (pages changed, redactions, ...): the
// old signatures can't survive that, so their values are removed and the fields
// stay as empty signature fields instead of showing as broken signatures.
export function clearSignatures(doc) {
  let cleared = 0
  for (const field of walkFields(doc)) {
    if (fieldType(field.dict) !== 'Sig') continue
    if (field.dict.has(PDFName.of('V'))) {
      field.dict.delete(PDFName.of('V'))
      field.dict.delete(PDFName.of('Lock'))
      cleared++
    }
  }
  doc.catalog.delete(PDFName.of('Perms'))
  return cleared
}
