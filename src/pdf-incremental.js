import {
  PDFDocument,
  PDFRef,
} from '../node_modules/pdf-lib/dist/pdf-lib.esm.js'
import { md5, encryptObjectForUpdate } from './pdf-crypto.js'

// Incremental update (ISO 32000-2 §7.5.6): the original file is kept byte for
// byte and only new or changed objects are appended after it, with a new
// cross-reference section that points back at the old one. Existing digital
// signatures cover the original bytes, so they stay valid.
//
//   const session = await beginIncrementalUpdate(originalBytes, plainBytes)
//   ...change session.doc (fill fields, add a signature field)...
//   const bytes = await finishIncrementalUpdate(session)
//
// `plainBytes` is the same document decrypted (or the original itself when it
// is not encrypted); object numbers match, so changed objects can be written
// back over the original's numbering, encrypted again when `security` is set.

const latin1 = new TextDecoder('latin1')

function tailText(bytes, n = 4096) {
  return latin1.decode(bytes.subarray(Math.max(0, bytes.length - n)))
}

// Offset of the last cross-reference section (the number after the last
// "startxref").
export function lastStartXref(bytes) {
  const m = /startxref\s+(\d+)\s*(?:%%EOF)?\s*$/.exec(tailText(bytes, 2048).replace(/[\s\0]+$/, ''))
  if (m) return Number(m[1])
  const all = [...tailText(bytes, 65536).matchAll(/startxref\s+(\d+)/g)]
  if (!all.length) throw new Error('This file has no cross-reference table to append to.')
  return Number(all[all.length - 1][1])
}

// True when the section at `offset` is a classic "xref" table, false when it is
// a cross-reference stream ("N 0 obj << /Type /XRef ...").
function isClassicXref(bytes, offset) {
  const head = latin1.decode(bytes.subarray(offset, offset + 32))
  return /^\s*xref/.test(head)
}

// /Size of the newest trailer or xref stream dictionary, so new objects get
// numbers the old file never used (not even for free entries).
function originalSize(bytes) {
  const sizes = [...tailText(bytes, 65536).matchAll(/\/Size\s+(\d+)/g)]
  return sizes.length ? Number(sizes[sizes.length - 1][1]) : 0
}

function serialize(obj) {
  const buf = new Uint8Array(obj.sizeInBytes())
  obj.copyBytesInto(buf, 0)
  return buf
}

function fingerprint(obj) {
  const bytes = serialize(obj)
  const h = md5(bytes)
  let s = bytes.length + ':'
  for (const b of h) s += b.toString(16).padStart(2, '0')
  return s
}

export async function beginIncrementalUpdate(originalBytes, plainBytes = originalBytes, security = null) {
  const doc = await PDFDocument.load(plainBytes, { updateMetadata: false, ignoreEncryption: true })
  const size = originalSize(originalBytes)
  if (size - 1 > doc.context.largestObjectNumber) doc.context.largestObjectNumber = size - 1
  // The /Encrypt object is not in the decrypted document; keep its number free.
  const encNum = security?.handler?.encRef?.[0]
  if (encNum > doc.context.largestObjectNumber) doc.context.largestObjectNumber = encNum
  const before = new Map()
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    before.set(ref.tag, fingerprint(obj))
  }
  return { doc, before, originalBytes, security }
}

// Objects that are new or differ from when the session began, by object number.
export function changedObjects(session) {
  const out = []
  for (const [ref, obj] of session.doc.context.enumerateIndirectObjects()) {
    const prev = session.before.get(ref.tag)
    if (prev === undefined || prev !== fingerprint(obj)) out.push([ref, obj])
  }
  out.sort((a, b) => a[0].objectNumber - b[0].objectNumber)
  return out
}

const enc = new TextEncoder()

function pad10(n) {
  return String(n).padStart(10, '0')
}

// Groups sorted object numbers into [start, count] runs.
function runs(numbers) {
  const out = []
  for (const n of numbers) {
    const last = out[out.length - 1]
    if (last && last[0] + last[1] === n) last[1]++
    else out.push([n, 1])
  }
  return out
}

function trailerEntries(ctx, security) {
  const info = ctx.trailerInfo
  let s = ''
  if (info.Root) s += ` /Root ${info.Root}`
  if (info.Info) s += ` /Info ${info.Info}`
  if (security?.handler?.encRef) {
    const [n, g] = security.handler.encRef
    s += ` /Encrypt ${n} ${g} R`
  }
  if (security?.handler?.id) s += ` /ID ${security.handler.id}`
  else if (info.ID) s += ` /ID ${info.ID}`
  return s
}

export async function finishIncrementalUpdate(session) {
  const { doc, originalBytes, security } = session
  await doc.flush()
  const changed = changedObjects(session)
  // Nothing to append: the file stays exactly as it was.
  if (!changed.length) return originalBytes.slice()
  const ctx = doc.context
  const encRef = security?.handler?.encRef ? PDFRef.of(...security.handler.encRef) : null

  const chunks = []
  let offset = originalBytes.length
  const push = (bytes) => {
    chunks.push(bytes)
    offset += bytes.length
  }
  // The original may not end with a newline.
  push(enc.encode('\n'))

  const entries = [] // [objectNumber, generation, offset]
  for (const [ref, original] of changed) {
    const obj = security ? await encryptObjectForUpdate(security, ref, original, encRef) : original
    entries.push([ref.objectNumber, ref.generationNumber, offset])
    push(enc.encode(`${ref.objectNumber} ${ref.generationNumber} obj\n`))
    push(serialize(obj))
    push(enc.encode('\nendobj\n'))
  }

  const prev = lastStartXref(originalBytes)
  const xrefOffset = offset
  if (isClassicXref(originalBytes, prev)) {
    const size = Math.max(ctx.largestObjectNumber + 1, originalSize(originalBytes))
    let table = 'xref\n'
    const byNumber = new Map(entries.map((e) => [e[0], e]))
    for (const [start, count] of runs(entries.map((e) => e[0]))) {
      table += `${start} ${count}\n`
      for (let n = start; n < start + count; n++) {
        const [, gen, off] = byNumber.get(n)
        table += `${pad10(off)} ${String(gen).padStart(5, '0')} n\r\n`
      }
    }
    table += `trailer\n<< /Size ${size}${trailerEntries(ctx, security)} /Prev ${prev} >>\n`
    push(enc.encode(table))
  } else {
    // A cross-reference stream for a file that uses them. Never encrypted.
    const selfRef = ctx.nextRef()
    entries.push([selfRef.objectNumber, 0, xrefOffset])
    entries.sort((a, b) => a[0] - b[0])
    const size = Math.max(ctx.largestObjectNumber + 1, originalSize(originalBytes))
    const rows = new Uint8Array(entries.length * 7)
    entries.forEach(([, gen, off], i) => {
      const o = i * 7
      rows[o] = 1
      rows[o + 1] = (off >>> 24) & 255
      rows[o + 2] = (off >>> 16) & 255
      rows[o + 3] = (off >>> 8) & 255
      rows[o + 4] = off & 255
      rows[o + 5] = (gen >>> 8) & 255
      rows[o + 6] = gen & 255
    })
    const index = runs(entries.map((e) => e[0])).map(([s, c]) => `${s} ${c}`).join(' ')
    push(enc.encode(
      `${selfRef.objectNumber} 0 obj\n<< /Type /XRef /Size ${size} /W [ 1 4 2 ] /Index [ ${index} ]` +
      `${trailerEntries(ctx, security)} /Prev ${prev} /Length ${rows.length} >>\nstream\n`,
    ))
    push(rows)
    push(enc.encode('\nendstream\nendobj\n'))
  }
  push(enc.encode(`startxref\n${xrefOffset}\n%%EOF\n`))

  const out = new Uint8Array(offset)
  out.set(originalBytes, 0)
  let o = originalBytes.length
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out
}
