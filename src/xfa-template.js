import { PDFName, PDFArray, PDFRawStream, PDFString, PDFHexString, decodePDFRawStream } from '../node_modules/pdf-lib/dist/pdf-lib.esm.js'

// Reads the parts of an XFA form's template that pdf.js leaves out: its
// signature fields. pdf.js lays a <signature> field out as an empty box, so the
// app draws the caption and the signing control itself (src/xfa-sign.js).
// Pure: no DOM, so it runs in the tests.

// The <template> XML of the document's XFA form, or '' when there is none.
export function readXfaTemplate(pdfLibDoc) {
  try {
    const acro = pdfLibDoc.catalog.lookup(PDFName.of('AcroForm'))
    const xfa = acro?.lookup?.(PDFName.of('XFA'))
    if (!xfa) return ''
    if (xfa instanceof PDFArray) {
      for (let i = 0; i + 1 < xfa.size(); i += 2) {
        const name = xfa.lookup(i)
        const label = name instanceof PDFString || name instanceof PDFHexString ? name.decodeText() : ''
        if (label === 'template') return streamText(xfa.lookup(i + 1))
      }
      return ''
    }
    // One stream holding the whole XDP package.
    const all = streamText(xfa)
    const m = all.match(/<template[\s>][\s\S]*?<\/template\s*>/)
    return m ? m[0] : ''
  } catch (err) {
    console.error('reading the XFA template failed', err)
    return ''
  }
}

function streamText(stream) {
  if (!(stream instanceof PDFRawStream)) return ''
  return new TextDecoder().decode(decodePDFRawStream(stream).decode())
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : m
    }
    return ENTITIES[e] ?? m
  })
}

function attr(attrs, name) {
  const m = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`))
  return m ? decodeEntities(m[2] ?? m[3]) : null
}

// Elements that are a step in a SOM path ("form1[0].#subform[2].Claim_Sig[0]").
const CONTAINERS = new Set(['subform', 'field', 'exclGroup', 'area', 'pageSet', 'pageArea', 'draw'])
// Elements whose content is not template structure.
const SKIP_CONTENT = new Set(['script', 'exData', 'text', 'speak', 'toolTip', 'proto', 'variables'])

// Signature fields of an XFA template, in template order:
// [{ name, som, caption }]. som is the field's full SOM name, which is also the
// name of the AcroForm signature field that signs it.
export function findXfaSignatureFields(templateXml) {
  const out = []
  if (!templateXml) return out
  // Each open element: { tag, name, counts: Map(key -> next index), som, field }
  const stack = [{ tag: '#root', counts: new Map(), som: '' }]
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g
  let m
  while ((m = re.exec(templateXml))) {
    if (!m[2]) continue
    const closing = m[1] === '/'
    const tag = m[2].replace(/^.*:/, '')
    const attrs = m[3] || ''
    const selfClosing = m[4] === '/'
    if (closing) {
      // Pop back to the matching element (tolerates stray tags).
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          const done = stack.splice(i)
          for (const el of done) if (el.field?.isSignature) out.push(el.field.result)
          break
        }
      }
      continue
    }
    const parent = stack[stack.length - 1]
    const el = { tag, counts: new Map(), som: parent.som }
    if (CONTAINERS.has(tag)) {
      const name = attr(attrs, 'name')
      const key = name || `#${tag}`
      const index = parent.counts.get(key) || 0
      parent.counts.set(key, index + 1)
      el.som = (parent.som ? parent.som + '.' : '') + `${key}[${index}]`
      if (tag === 'field') {
        el.field = { isSignature: false, result: { name: name || '', som: el.som, caption: '' } }
      }
    } else {
      // Not a SOM step: its children count among the nearest container's.
      el.counts = parent.counts
    }
    const field = nearestField(stack)
    if (field && tag === 'signature' && stack[stack.length - 1].tag === 'ui') field.isSignature = true
    if (selfClosing) {
      if (el.field?.isSignature) out.push(el.field.result)
      continue
    }
    if (SKIP_CONTENT.has(tag)) {
      // Take the text of a caption, then jump past the element's content.
      const end = templateXml.indexOf(`</${m[2]}`, re.lastIndex)
      const body = end >= 0 ? templateXml.slice(re.lastIndex, end) : ''
      if (field && !field.result.caption && inCaption(stack)) {
        field.result.caption = decodeEntities(body.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
      }
      if (end >= 0) re.lastIndex = templateXml.indexOf('>', end) + 1
      continue
    }
    stack.push(el)
  }
  return out
}

function nearestField(stack) {
  for (let i = stack.length - 1; i > 0; i--) {
    if (stack[i].field) return stack[i].field
    if (CONTAINERS.has(stack[i].tag)) return null
  }
  return null
}

function inCaption(stack) {
  for (let i = stack.length - 1; i > 0; i--) {
    if (stack[i].tag === 'caption') return true
    if (stack[i].field) return false
  }
  return false
}

// Matches the template's signature fields to the boxes pdf.js laid out. pdf.js
// gives a signature field an empty `xfaField` div that carries the field's
// name, so the k-th such box named N is the k-th signature field named N.
// pagesHtml: page.getXfa() results in page order. Returns Map(element id ->
// { name, som, caption }).
export function mapXfaSignatureBoxes(pagesHtml, signatureFields) {
  const byName = new Map()
  for (const f of signatureFields) {
    if (!byName.has(f.name)) byName.set(f.name, [])
    byName.get(f.name).push(f)
  }
  const used = new Map()
  const out = new Map()
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    const a = node.attributes
    const name = a?.xfaName
    if (name && byName.has(name) && a.class?.includes('xfaField') && !(node.children?.length)) {
      const k = used.get(name) || 0
      const field = byName.get(name)[k]
      if (field && a.id) {
        out.set(a.id, field)
        used.set(name, k + 1)
      }
    }
    for (const c of node.children || []) walk(c)
  }
  for (const html of pagesHtml) walk(html)
  return out
}
