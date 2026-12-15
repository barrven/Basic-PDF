// Password-protected and digitally signed PDFs: decryption against files made
// by qpdf, putting the protection back on save, permissions, reading existing
// signatures, and incremental saves that keep those signatures valid.
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { installMocks, installNativeAPI, calls, resetCalls, fake } from './helpers/mocks.mjs'
import { makePdf, load, pageMarkers, pageContent, PDFName, PDFDict, PDFString, PNG_DATA_URL } from './helpers/pdf.mjs'

installMocks()
const { appState, dispatch, PRIMARY_SOURCE_ID, setPermissionDeniedHandler, permissionFor } = await import('../src/state.js')
const engine = await import('../src/pdf-engine.js')
const crypto = await import('../src/pdf-crypto.js')
const { addSignaturePlaceholder, readDocumentSignatures, BYTE_RANGE_PLACEHOLDER, SIGNED_SAVE_OPTIONS } =
  await import('../src/pdf-signature.js')
const { beginIncrementalUpdate, finishIncrementalUpdate, lastStartXref } = await import('../src/pdf-incremental.js')
const text = await import('../src/security-text.js')

const fixture = (name) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)))
const latin1 = (bytes) => new TextDecoder('latin1').decode(bytes)
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')

// A pdf.js stand-in: n pages of 300x400.
function pdfjsFor(n) {
  return {
    numPages: n,
    getPage: async () => ({
      rotate: 0,
      getViewport: () => ({ width: 300, height: 400 }),
      getAnnotations: async () => [],
    }),
    getFieldObjects: async () => null,
  }
}

// What the shell's sign_pdf does to the placeholder, minus the cryptography:
// fill in the real /ByteRange and put some bytes in /Contents.
function fakeSign(bytes) {
  const s = latin1(bytes)
  const br = s.indexOf(BYTE_RANGE_PLACEHOLDER)
  assert.notEqual(br, -1, 'placeholder present')
  assert.equal(s.indexOf(BYTE_RANGE_PLACEHOLDER, br + 1), -1, 'exactly one placeholder')
  const m = /\/Contents <(0{64,})>/.exec(s)
  const start = m.index + '/Contents '.length
  const end = start + m[1].length + 2
  const range = `/ByteRange [ 0 ${String(start).padStart(10, '0')} ${String(end).padStart(10, '0')} ${String(bytes.length - end).padStart(10, '0')} ]`
  assert.equal(range.length, BYTE_RANGE_PLACEHOLDER.length)
  const out = bytes.slice()
  out.set(new TextEncoder().encode(range), br)
  out.set(new TextEncoder().encode('3082'), start + 1)
  return out
}

async function signedPdf({ form = true } = {}) {
  const doc = await load(await makePdf({ pages: 2, form }))
  addSignaturePlaceholder(doc, doc.getPage(0), { x: 10, y: 10, width: 60, height: 30 }, { name: 'First Signer' })
  return fakeSign(await doc.save(SIGNED_SAVE_OPTIONS))
}

// Every entry of the new cross-reference section points at "N G obj".
function assertXrefEntriesPointAtObjects(bytes) {
  const s = latin1(bytes)
  const offset = lastStartXref(bytes)
  if (s.startsWith('xref', offset)) {
    const section = s.slice(offset, s.indexOf('trailer', offset))
    const lines = section.split(/\r?\n/).slice(1)
    let num = 0
    for (const line of lines) {
      const sub = /^(\d+) (\d+)$/.exec(line.trim())
      if (sub) { num = Number(sub[1]); continue }
      const e = /^(\d{10}) (\d{5}) n/.exec(line)
      if (!e) continue
      assert.ok(s.startsWith(`${num} ${Number(e[2])} obj`, Number(e[1])), `object ${num} at ${e[1]}`)
      num++
    }
  } else {
    assert.match(s.slice(offset, offset + 80), /^\d+ 0 obj\s*<< \/Type \/XRef/)
  }
}

async function open(bytes, path = 'C:\\in.pdf', pages = 2) {
  dispatch({ type: 'CLOSE_FILE' })
  fake.pdfjs = pdfjsFor(pages)
  return engine.loadFromBytes(path, bytes)
}

async function save() {
  resetCalls()
  await engine.saveDocument(appState.filePath)
  assert.deepEqual(calls.errors, [], 'no error modal')
  return calls.saved.at(-1)?.bytes
}

beforeEach(() => {
  resetCalls()
  fake.passwords = []
  installNativeAPI({ verifySignatures: async (b, ranges) => ranges.map(() => ({ status: 'unknown', intact: true })) })
})

describe('crypto primitives', () => {
  test('MD5 and RC4 match published test vectors', () => {
    assert.equal(hex(crypto.md5(new Uint8Array(0))), 'd41d8cd98f00b204e9800998ecf8427e')
    assert.equal(hex(crypto.md5(new TextEncoder().encode('abc'))), '900150983cd24fb0d6963f7d28e17f72')
    const long = new TextEncoder().encode('12345678901234567890123456789012345678901234567890123456789012345678901234567890')
    assert.equal(hex(crypto.md5(long)), '57edf4a22be3c955ac49da2e2107b67a')
    assert.equal(hex(crypto.rc4(new TextEncoder().encode('Key'), new TextEncoder().encode('Plaintext'))), 'bbf316e8d940af0ad3')
  })

  test('permission bits map to what the app enforces', () => {
    // qpdf --print=none --modify=none --extract=n
    assert.deepEqual(crypto.permissionsFromP(-3392), {
      print: false, modify: false, copy: false, annotate: false, fillForms: false, assemble: false,
    })
    assert.equal(Object.values(crypto.permissionsFromP(-4)).every(Boolean), true)
  })
})

describe('decrypting files made by qpdf', () => {
  const kinds = {
    'rc4-40.pdf': '40-bit RC4',
    'rc4-128.pdf': '128-bit RC4',
    'aes-128.pdf': '128-bit AES',
    'aes-256.pdf': '256-bit AES',
    'aes-256-r5.pdf': '256-bit AES',
  }
  for (const [name, description] of Object.entries(kinds)) {
    test(`${name}: user and owner passwords open it, others don't`, async () => {
      const bytes = fixture(name)
      assert.equal((await crypto.decryptPdf(bytes, '')).status, 'password')
      assert.equal((await crypto.decryptPdf(bytes, 'nope')).status, 'password')
      const asUser = await crypto.decryptPdf(bytes, 'user')
      assert.equal(asUser.status, 'ok')
      assert.equal(asUser.security.owner, false)
      assert.equal(asUser.security.description, description)
      const asOwner = await crypto.decryptPdf(bytes, 'owner')
      assert.equal(asOwner.security.owner, true)
      // Strings (the page markers) and streams (the page text) are readable.
      assert.deepEqual(await pageMarkers(asUser.bytes), ['marker-0', 'marker-1'])
      const doc = await load(asUser.bytes)
      assert.match(pageContent(doc.getPage(0)), /Tj|TJ/)
      assert.equal(doc.context.trailerInfo.Encrypt, undefined)
      assert.deepEqual(doc.getForm().getFields().map((f) => f.getName()).sort(), ['agree', 'color', 'name', 'pick'])
    })

    test(`${name}: saving puts the same protection back`, async () => {
      const { bytes: plain, security } = await crypto.decryptPdf(fixture(name), 'user')
      const out = await crypto.encryptPdfBytes(plain, security)
      assert.doesNotMatch(latin1(out), /marker-0/)
      assert.equal((await crypto.decryptPdf(out, '')).status, 'password')
      const again = await crypto.decryptPdf(out, 'user')
      assert.equal(again.status, 'ok')
      assert.deepEqual(await pageMarkers(again.bytes), ['marker-0', 'marker-1'])
      assert.equal((await crypto.decryptPdf(out, 'owner')).security.owner, true)
    })
  }

  test('a file with only an owner password opens without a prompt but keeps its restrictions', async () => {
    const r = await crypto.decryptPdf(fixture('restricted.pdf'), '')
    assert.equal(r.status, 'ok')
    assert.equal(r.security.owner, false)
    assert.equal(r.security.permissions.print, false)
    assert.equal(r.security.permissions.modify, false)
    assert.equal(r.security.permissions.copy, false)
    assert.equal((await crypto.decryptPdf(fixture('restricted.pdf'), 'owner')).security.owner, true)
  })

  test('a plain file is reported as plain', async () => {
    assert.equal((await crypto.decryptPdf(await makePdf())).status, 'plain')
  })
})

describe('opening protected files', () => {
  test('asks for the password until it is right, then opens the decrypted document', async () => {
    fake.passwords = ['wrong', 'user']
    assert.equal(await open(fixture('aes-256.pdf'), 'C:\\locked.pdf'), true)
    assert.deepEqual(calls.passwordPrompts, [{ name: 'locked.pdf', retry: false }, { name: 'locked.pdf', retry: true }])
    assert.equal(appState.filePath, 'C:\\locked.pdf')
    assert.equal(appState.security.owner, false)
    assert.deepEqual(await pageMarkers(appState.fileBytes), ['marker-0', 'marker-1'])
    assert.equal(appState.originalBytes.length, fixture('aes-256.pdf').length)
  })

  test('cancelling the prompt leaves the open document alone', async () => {
    await open(await makePdf({ pages: 2 }), 'C:\\first.pdf')
    fake.passwords = [null]
    assert.equal(await open(fixture('aes-128.pdf'), 'C:\\locked.pdf').catch(() => 'threw'), false)
    assert.deepEqual(calls.errors, [])
  })

  test('saving a protected file keeps it protected, with the edits in it', async () => {
    fake.passwords = ['user']
    await open(fixture('rc4-128.pdf'))
    dispatch({ type: 'SET_ROTATION', indices: [1], rotation: 90 })
    const out = await save()
    assert.equal((await crypto.decryptPdf(out, '')).status, 'password')
    const reopened = await crypto.decryptPdf(out, 'user')
    const doc = await load(reopened.bytes)
    assert.equal(doc.getPage(1).getRotation().angle, 90)
  })

  test('form entries in a protected file are saved encrypted', async () => {
    fake.passwords = ['owner']
    await open(fixture('aes-256.pdf'))
    appState.formFields = { [`${PRIMARY_SOURCE_ID}:0`]: true } // what pdf.js would detect
    dispatch({ type: 'SET_FIELD_VALUE', key: `${PRIMARY_SOURCE_ID}:name`, value: 'Secret Name' })
    const out = await save()
    assert.doesNotMatch(latin1(out), /Secret Name/)
    const doc = await load((await crypto.decryptPdf(out, 'user')).bytes)
    assert.equal(doc.getForm().getTextField('name').getText(), 'Secret Name')
  })
})

describe('permissions', () => {
  test('edits the document forbids are refused and reported', async () => {
    const denied = []
    setPermissionDeniedHandler((p) => denied.push(p))
    try {
      await open(fixture('restricted.pdf'))
      assert.equal(calls.passwordPrompts.length, 0)
      const before = appState.pages
      dispatch({ type: 'SET_ROTATION', indices: [0], rotation: 90 })
      dispatch({ type: 'ADD_ANNOTATION', annotation: { id: 'a', type: 'highlight', pageIndex: 0, rects: [] } })
      dispatch({ type: 'SET_FIELD_VALUE', key: `${PRIMARY_SOURCE_ID}:name`, value: 'x' })
      assert.equal(appState.pages, before)
      assert.deepEqual(appState.annotations, [])
      assert.deepEqual(appState.fieldValues, {})
      assert.equal(appState.dirty, false)
      assert.deepEqual(denied, ['assemble', 'annotate', 'fillForms'])
    } finally {
      setPermissionDeniedHandler(null)
    }
  })

  test('printing is refused when the author forbids it', async () => {
    await open(fixture('restricted.pdf'))
    await engine.printDocument()
    assert.match(calls.toasts.at(-1), /don't allow printing/)
  })

  test('the owner password lifts the restrictions', async () => {
    fake.passwords = ['owner']
    // restricted.pdf opens without a prompt; a file with a user password shows
    // how an owner login is treated.
    await open(fixture('aes-256.pdf'))
    assert.equal(appState.permissions, null)
  })

  test('a certification signature limits changes by its DocMDP level', () => {
    assert.equal(engine.effectivePermissions(null, null), null)
    const p1 = engine.effectivePermissions(null, 1)
    assert.equal(p1.fillForms, false)
    assert.equal(p1.print, true)
    const p2 = engine.effectivePermissions(null, 2)
    assert.equal(p2.fillForms, true)
    assert.equal(p2.annotate, false)
    assert.equal(p2.assemble, false)
    assert.equal(engine.effectivePermissions(null, 3).annotate, true)
  })

  test('which permission each edit needs', () => {
    assert.equal(permissionFor({ type: 'SET_PAGE_ORDER' }), 'assemble')
    assert.equal(permissionFor({ type: 'ADD_SIGNATURE', signature: { digital: true } }), 'fillForms')
    assert.equal(permissionFor({ type: 'ADD_SIGNATURE', signature: {} }), 'annotate')
    assert.equal(permissionFor({ type: 'ADD_ANNOTATION', annotation: { type: 'redact' } }), 'modify')
    assert.equal(permissionFor({ type: 'SET_ZOOM' }), null)
  })
})

describe('existing signatures', () => {
  test('signature fields, signer details and DocMDP are read from the document', async () => {
    const doc = await load(await signedPdf())
    const sigDict = doc.context.lookup(doc.getForm().acroForm.getAllFields()
      .map(([f]) => f).find((f) => f.dict.get(PDFName.of('FT')) === PDFName.of('Sig')).dict.get(PDFName.of('V')))
    sigDict.set(PDFName.of('Reference'), doc.context.obj([{ TransformMethod: 'DocMDP', TransformParams: { P: 2 } }]))
    const info = readDocumentSignatures(doc)
    assert.equal(info.signatures.length, 1)
    assert.equal(info.signatures[0].fieldName, 'Signature1')
    assert.equal(info.signatures[0].name, 'First Signer')
    assert.equal(info.signatures[0].byteRange.length, 4)
    assert.equal(info.docMdp, 2)
    assert.deepEqual(info.emptyFields, [])
  })

  test('a second signature gets its own field name', async () => {
    const doc = await load(await signedPdf())
    addSignaturePlaceholder(doc, doc.getPage(1), { x: 10, y: 10, width: 60, height: 30 })
    const names = doc.getForm().getFields().map((f) => f.getName())
    assert.ok(names.includes('Signature1') && names.includes('Signature2'), names.join())
  })
})

describe('incremental saves keep existing signatures', () => {
  test('filling a field appends to the original bytes instead of rewriting them', async () => {
    const original = await signedPdf()
    await open(original)
    assert.equal(appState.docSignatures.length, 1)
    dispatch({ type: 'SET_FIELD_VALUE', key: `${PRIMARY_SOURCE_ID}:name`, value: 'Filled later' })
    assert.equal(engine.canSaveIncrementally(), true)
    const out = await save()
    assert.deepEqual(out.subarray(0, original.length), original, 'original bytes untouched')
    assert.ok(out.length > original.length)
    assert.match(latin1(out.subarray(original.length)), /\/Prev \d+/)
    assertXrefEntriesPointAtObjects(out)
    const doc = await load(out)
    assert.equal(doc.getForm().getTextField('name').getText(), 'Filled later')
    assert.equal(readDocumentSignatures(doc).signatures.length, 1)
  })

  test('adding a digital signature to a signed file signs an appended revision', async () => {
    const original = await signedPdf()
    await open(original)
    dispatch({
      type: 'ADD_SIGNATURE',
      signature: { id: 'd', pageIndex: 1, x: 20, y: 20, width: 80, height: 40, opacity: 1, dataUrl: PNG_DATA_URL, digital: true, identityId: 'me', signerLabel: 'Second' },
    })
    const out = await save()
    assert.equal(calls.signed.length, 1)
    const unsigned = calls.signed[0].bytes
    assert.deepEqual(unsigned.subarray(0, original.length), original)
    // Exactly one placeholder, and it is in the appended part.
    assert.ok(latin1(unsigned).indexOf(BYTE_RANGE_PLACEHOLDER) > original.length)
    assertXrefEntriesPointAtObjects(unsigned)
    const info = readDocumentSignatures(await load(fakeSign(out)))
    assert.deepEqual(info.signatures.map((s) => s.fieldName), ['Signature1', 'Signature2'])
    // The stamp is the new widget's appearance, not drawn into the page.
    const doc = await load(out)
    const widget = doc.getPage(1).node.Annots().lookup(0, PDFDict)
    assert.ok(widget.get(PDFName.of('AP')), 'widget has an appearance')
  })

  test('saving a signed file with no edits leaves it byte for byte the same', async () => {
    const original = await signedPdf()
    await open(original)
    assert.deepEqual(await save(), original)
  })

  test('a file that uses a classic xref table gets a classic table appended', async () => {
    const doc = await load(await makePdf({ pages: 1, form: true }))
    addSignaturePlaceholder(doc, doc.getPage(0), { x: 10, y: 10, width: 60, height: 30 })
    const original = fakeSign(await doc.save({ useObjectStreams: false }))
    const session = await beginIncrementalUpdate(original)
    session.doc.getForm().getTextField('name').setText('classic')
    const out = await finishIncrementalUpdate(session)
    assert.match(latin1(out.subarray(original.length)), /\nxref\n/)
    assertXrefEntriesPointAtObjects(out)
  })

  test('page edits on a signed file ask first, and a yes removes the signatures', async () => {
    await open(await signedPdf())
    appState.formFields = { [`${PRIMARY_SOURCE_ID}:0`]: true } // what pdf.js would detect
    const asked = []
    installNativeAPI({ confirm: async (m) => (asked.push(m), false) })
    dispatch({ type: 'SET_ROTATION', indices: [0], rotation: 90 })
    assert.equal(engine.canSaveIncrementally(), false)
    resetCalls()
    await engine.saveDocument(appState.filePath)
    assert.equal(asked.length, 1)
    assert.match(asked[0], /will remove it/)
    assert.equal(calls.saved.length, 0, 'cancelled')

    installNativeAPI({ confirm: async () => true })
    const out = await save()
    const doc = await load(out)
    assert.equal(readDocumentSignatures(doc).signatures.length, 0)
    assert.deepEqual(readDocumentSignatures(doc).emptyFields, ['Signature1'])
  })

  test('a protected, signed file stays protected and keeps its signature on an incremental save', async () => {
    // Sign a decrypted copy of the qpdf fixture, then protect it like the original.
    const { bytes: plain, security } = await crypto.decryptPdf(fixture('aes-128.pdf'), 'user')
    const doc = await load(plain)
    addSignaturePlaceholder(doc, doc.getPage(0), { x: 10, y: 10, width: 60, height: 30 })
    const original = fakeSign(await crypto.encryptPdfBytes(await doc.save(SIGNED_SAVE_OPTIONS), security))

    fake.passwords = ['user']
    await open(original)
    assert.equal(appState.docSignatures.length, 1)
    dispatch({ type: 'SET_FIELD_VALUE', key: `${PRIMARY_SOURCE_ID}:name`, value: 'Protected entry' })
    const out = await save()
    assert.deepEqual(out.subarray(0, original.length), original)
    assert.doesNotMatch(latin1(out), /Protected entry/)
    assertXrefEntriesPointAtObjects(out)
    const reopened = await crypto.decryptPdf(out, 'user')
    assert.equal(reopened.status, 'ok')
    const back = await load(reopened.bytes)
    assert.equal(back.getForm().getTextField('name').getText(), 'Protected entry')
    assert.equal(readDocumentSignatures(back).signatures.length, 1)
  })
})

describe('wording', () => {
  const sig = (check, extra = {}) => ({ name: 'Ann', byteRange: [0, 1, 2, 3], check, ...extra })

  test('the banner summarises signature checks and restrictions', () => {
    assert.equal(text.documentNotice({ docSignatures: [] }), null)
    assert.match(text.documentNotice({ docSignatures: [sig(undefined)] }), /Checking the digital signature/)
    assert.match(text.documentNotice({ docSignatures: [sig({ status: 'valid', signer: 'Ann B' })] }), /Signed by Ann B\. The signature is valid/)
    assert.match(text.documentNotice({ docSignatures: [sig({ status: 'unknown' })] }), /not been altered.*not verified/)
    assert.match(text.documentNotice({ docSignatures: [sig({ status: 'valid' }), sig({ status: 'invalid' })] }), /At least one .* invalid/)
    assert.match(text.documentNotice({ docMdp: 1 }), /certified: no changes/)
    const restricted = { owner: false, permissions: { print: false, copy: false, modify: true, annotate: true, fillForms: true, assemble: true } }
    assert.match(text.documentNotice({ security: restricted }), /restricts printing and copying text/)
    assert.equal(text.documentNotice({ security: { owner: true, permissions: restricted.permissions } }), null)
  })

  test('a signature entry explains its status', () => {
    assert.match(text.describeSignature(sig({ status: 'invalid', problem: 'Changed.' })).summary, /^Invalid\. Changed\./)
    const later = text.describeSignature(sig({ status: 'unknown', intact: true, coversWholeFile: false, selfSigned: true }))
    assert.equal(later.status, 'unknown')
    assert.ok(later.details.some((d) => /changed after this signature/.test(d)))
    assert.ok(later.details.includes('Self-signed certificate'))
    assert.equal(text.describeSignature({ name: 'X', byteRange: null }).status, 'error')
  })
})
