import {
  PDFParser,
  PDFObjectStreamParser,
  PDFXRefStreamParser,
  PDFDocument,
  PDFRawStream,
  PDFStream,
  PDFDict,
  PDFArray,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  PDFHexString,
} from '../node_modules/pdf-lib/dist/pdf-lib.esm.js'

// Password-protected PDFs (the Standard security handler, ISO 32000-2 §7.6.4).
// pdf-lib cannot read encrypted files, so a protected document is decrypted
// once when it is opened: every string and stream is replaced by its plain
// value and /Encrypt is dropped. The rest of the app then works on plain bytes.
// On save, encryptPdfBytes() puts the same protection (same file key, same
// /Encrypt dictionary, same /ID) back on the output.
//
// Supported: RC4 40/128-bit (R2, R3), RC4 or AES-128 crypt filters (R4), and
// AES-256 (R5, R6). Certificate (public-key) security is not.

const PAD = Uint8Array.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
])

// ───────────── Primitives ─────────────

function concat(...parts) {
  let len = 0
  for (const p of parts) len += p.length
  const out = new Uint8Array(len)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0)

export function md5(data) {
  const bitLen = data.length * 8
  const padded = new Uint8Array((((data.length + 8) >> 6) + 1) << 6)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, bitLen >>> 0, true)
  view.setUint32(padded.length - 4, Math.floor(bitLen / 2 ** 32), true)
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476
  const M = new Uint32Array(16)
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = view.getUint32(off + i * 4, true)
    let A = a0, B = b0, C = c0, D = d0
    for (let i = 0; i < 64; i++) {
      let F, g
      if (i < 16) { F = (B & C) | (~B & D); g = i }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15 }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15 }
      else { F = C ^ (B | ~D); g = (7 * i) & 15 }
      F = (F + A + MD5_K[i] + M[g]) >>> 0
      A = D
      D = C
      C = B
      B = (B + ((F << MD5_S[i]) | (F >>> (32 - MD5_S[i])))) >>> 0
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }
  const out = new Uint8Array(16)
  const ov = new DataView(out.buffer)
  ov.setUint32(0, a0, true)
  ov.setUint32(4, b0, true)
  ov.setUint32(8, c0, true)
  ov.setUint32(12, d0, true)
  return out
}

export function rc4(key, data) {
  const s = new Uint8Array(256)
  for (let i = 0; i < 256; i++) s[i] = i
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255
    const t = s[i]; s[i] = s[j]; s[j] = t
  }
  const out = new Uint8Array(data.length)
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255
    j = (j + s[i]) & 255
    const t = s[i]; s[i] = s[j]; s[j] = t
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255]
  }
  return out
}

const subtle = () => globalThis.crypto.subtle

async function sha(bits, data) {
  return new Uint8Array(await subtle().digest(`SHA-${bits}`, data))
}

async function aesKey(key, usage) {
  return subtle().importKey('raw', key, { name: 'AES-CBC' }, false, [usage])
}

// AES-CBC with PKCS#7 padding (what PDF uses for strings and streams).
async function aesCbcEncrypt(key, iv, data) {
  const k = await aesKey(key, 'encrypt')
  return new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv }, k, data))
}

async function aesCbcDecrypt(key, iv, data) {
  const k = await aesKey(key, 'decrypt')
  return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv }, k, data))
}

// AES-CBC over whole blocks, no padding. WebCrypto always pads: on encrypt,
// drop the padding block; on decrypt, append a block that decrypts to padding.
async function aesCbcEncryptNoPad(key, iv, data) {
  const out = await aesCbcEncrypt(key, iv, data)
  return out.subarray(0, data.length)
}

async function aesCbcDecryptNoPad(key, iv, data) {
  const last = data.length >= 16 ? data.subarray(data.length - 16) : iv
  const pad = new Uint8Array(16).fill(16)
  for (let i = 0; i < 16; i++) pad[i] ^= last[i]
  const extra = (await aesCbcEncrypt(key, new Uint8Array(16), pad)).subarray(0, 16)
  return aesCbcDecrypt(key, iv, concat(data, extra))
}

function randomBytes(n) {
  return globalThis.crypto.getRandomValues(new Uint8Array(n))
}

// ───────────── Security dictionary ─────────────

function num(dict, key, fallback) {
  const v = dict.lookup(PDFName.of(key))
  return v instanceof PDFNumber ? v.asNumber() : fallback
}

function bytesOf(obj) {
  if (obj instanceof PDFString || obj instanceof PDFHexString) return obj.asBytes()
  return null
}

function nameOf(obj) {
  return obj instanceof PDFName ? obj.decodeText() : null
}

// Crypt filter method for /StmF or /StrF: 'none' | 'rc4' | 'aes128' | 'aes256'.
function cryptMethod(dict, V, entry) {
  if (V < 4) return 'rc4'
  const filterName = nameOf(dict.lookup(PDFName.of(entry))) || 'Identity'
  if (filterName === 'Identity') return 'none'
  const cf = dict.lookup(PDFName.of('CF'))
  const filter = cf instanceof PDFDict ? cf.lookup(PDFName.of(filterName)) : null
  const cfm = filter instanceof PDFDict ? nameOf(filter.lookup(PDFName.of('CFM'))) : null
  if (cfm === 'V2') return 'rc4'
  if (cfm === 'AESV2') return 'aes128'
  if (cfm === 'AESV3') return 'aes256'
  if (cfm === 'None') return 'none'
  return 'unsupported'
}

// Permission bits of /P (ISO 32000-2 Table 22), 1-based.
export function permissionsFromP(P) {
  const bit = (n) => ((P >>> (n - 1)) & 1) === 1
  return {
    print: bit(3),
    modify: bit(4),
    copy: bit(5),
    annotate: bit(6),
    fillForms: bit(9) || bit(6),
    assemble: bit(11) || bit(4),
  }
}

export const FULL_PERMISSIONS = Object.freeze({
  print: true, modify: true, copy: true, annotate: true, fillForms: true, assemble: true,
})

// Reads the trailer's /Encrypt. null when the document is not encrypted.
export function readSecurity(context) {
  const encRef = context.trailerInfo.Encrypt
  if (!encRef) return null
  const dict = encRef instanceof PDFRef ? context.lookup(encRef) : encRef
  if (!(dict instanceof PDFDict)) return null
  const filter = nameOf(dict.lookup(PDFName.of('Filter')))
  const V = num(dict, 'V', 0)
  const R = num(dict, 'R', 0)
  const idArr = context.trailerInfo.ID
  const idObj = idArr instanceof PDFRef ? context.lookup(idArr) : idArr
  let id0 = new Uint8Array(0)
  if (idObj instanceof PDFArray && idObj.size() > 0) id0 = bytesOf(idObj.lookup(0)) || id0
  const encryptMetadataObj = dict.lookup(PDFName.of('EncryptMetadata'))
  const sec = {
    encRef: encRef instanceof PDFRef ? encRef : null,
    dict,
    idArray: idObj instanceof PDFArray ? idObj : null,
    filter,
    V,
    R,
    length: V === 1 ? 40 : num(dict, 'Length', 40),
    O: bytesOf(dict.lookup(PDFName.of('O'))) || new Uint8Array(0),
    U: bytesOf(dict.lookup(PDFName.of('U'))) || new Uint8Array(0),
    OE: bytesOf(dict.lookup(PDFName.of('OE'))),
    UE: bytesOf(dict.lookup(PDFName.of('UE'))),
    P: num(dict, 'P', -1) | 0,
    encryptMetadata: encryptMetadataObj ? encryptMetadataObj.toString() !== 'false' : true,
    id0,
    stm: cryptMethod(dict, V, 'StmF'),
    str: cryptMethod(dict, V, 'StrF'),
  }
  if (V === 4 || V === 5) {
    // /Length of a crypt filter wins when it names the key size.
    const keyBits = { aes128: 128, aes256: 256 }[sec.stm]
    if (keyBits) sec.length = keyBits
  }
  sec.supported = filter === 'Standard' && [1, 2, 4, 5].includes(V) && [2, 3, 4, 5, 6].includes(R) &&
    sec.stm !== 'unsupported' && sec.str !== 'unsupported'
  return sec
}

// ───────────── Authentication ─────────────

function latin1Password(password) {
  const out = []
  for (const ch of String(password || '')) {
    const c = ch.codePointAt(0)
    out.push(c < 256 ? c : 0x3f)
    if (out.length >= 32) break
  }
  return Uint8Array.from(out)
}

function padPassword(password) {
  const pw = latin1Password(password)
  return concat(pw, PAD.subarray(0, 32 - pw.length))
}

function utf8Password(password) {
  return new TextEncoder().encode(String(password || '').normalize('NFKC')).subarray(0, 127)
}

function int32le(n) {
  return Uint8Array.from([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255])
}

// Algorithm 2: file key from a (padded) user password, R2-R4.
function computeFileKeyR4(sec, paddedPw) {
  const n = sec.R === 2 ? 5 : sec.length / 8
  const parts = [paddedPw, sec.O.subarray(0, 32), int32le(sec.P), sec.id0]
  if (sec.R >= 4 && !sec.encryptMetadata) parts.push(Uint8Array.from([255, 255, 255, 255]))
  let hash = md5(concat(...parts))
  if (sec.R >= 3) {
    for (let i = 0; i < 50; i++) hash = md5(hash.subarray(0, n))
  }
  return hash.slice(0, n)
}

// Algorithms 4/5: the /U value a key produces.
function computeU(sec, key) {
  if (sec.R === 2) return rc4(key, PAD)
  let x = rc4(key, md5(concat(PAD, sec.id0)))
  for (let i = 1; i <= 19; i++) x = rc4(key.map((b) => b ^ i), x)
  return x
}

function checkUserR4(sec, paddedPw) {
  const key = computeFileKeyR4(sec, paddedPw)
  const u = computeU(sec, key)
  const n = sec.R === 2 ? 32 : 16
  return equalBytes(u.subarray(0, n), sec.U.subarray(0, n)) ? key : null
}

// Algorithm 7: owner password → the user password it unlocks.
function userPasswordFromOwner(sec, password) {
  const n = sec.R === 2 ? 5 : sec.length / 8
  let hash = md5(padPassword(password))
  if (sec.R >= 3) for (let i = 0; i < 50; i++) hash = md5(hash)
  const okey = hash.subarray(0, n)
  let x = sec.O.subarray(0, 32)
  if (sec.R === 2) return rc4(okey, x)
  for (let i = 19; i >= 0; i--) x = rc4(okey.map((b) => b ^ i), x)
  return x
}

// Algorithm 2.B (R6) or plain SHA-256 (R5).
async function hashR56(sec, pw, salt, udata) {
  let K = await sha(256, concat(pw, salt, udata))
  if (sec.R === 5) return K
  let round = 0
  for (;;) {
    const block = concat(pw, K, udata)
    const K1 = new Uint8Array(block.length * 64)
    for (let i = 0; i < 64; i++) K1.set(block, i * block.length)
    const E = await aesCbcEncryptNoPad(K.subarray(0, 16), K.subarray(16, 32), K1)
    let sum = 0
    for (let i = 0; i < 16; i++) sum += E[i]
    K = await sha([256, 384, 512][sum % 3], E)
    round++
    if (round >= 64 && E[E.length - 1] <= round - 32) break
  }
  return K.subarray(0, 32)
}

async function authenticateR56(sec, password) {
  const pw = utf8Password(password)
  const U = sec.U.subarray(0, 48)
  const O = sec.O.subarray(0, 48)
  if (sec.OE && equalBytes(await hashR56(sec, pw, O.subarray(32, 40), U), O.subarray(0, 32))) {
    const k = await hashR56(sec, pw, O.subarray(40, 48), U)
    return { fileKey: await aesCbcDecryptNoPad(k, new Uint8Array(16), sec.OE), owner: true }
  }
  if (sec.UE && equalBytes(await hashR56(sec, pw, U.subarray(32, 40), new Uint8Array(0)), U.subarray(0, 32))) {
    const k = await hashR56(sec, pw, U.subarray(40, 48), new Uint8Array(0))
    return { fileKey: await aesCbcDecryptNoPad(k, new Uint8Array(16), sec.UE), owner: false }
  }
  return null
}

// { fileKey, owner } when `password` opens the document, else null. Tries the
// password as the owner password first, like Acrobat, so the owner gets full
// rights.
export async function authenticate(sec, password) {
  if (sec.R >= 5) return authenticateR56(sec, password)
  const asOwner = checkUserR4(sec, userPasswordFromOwner(sec, password))
  if (asOwner) return { fileKey: asOwner, owner: true }
  const asUser = checkUserR4(sec, padPassword(password))
  if (asUser) return { fileKey: asUser, owner: false }
  return null
}

// ───────────── Per-object crypto ─────────────

function objectKey(sec, fileKey, ref, aes) {
  if (sec.R >= 5) return fileKey
  const n = fileKey.length
  const extra = Uint8Array.from([
    ref.objectNumber & 255, (ref.objectNumber >> 8) & 255, (ref.objectNumber >> 16) & 255,
    ref.generationNumber & 255, (ref.generationNumber >> 8) & 255,
  ])
  const salt = aes ? Uint8Array.from([0x73, 0x41, 0x6c, 0x54]) : new Uint8Array(0)
  return md5(concat(fileKey, extra, salt)).subarray(0, Math.min(n + 5, 16))
}

async function cryptBytes(sec, fileKey, ref, method, data, encrypt) {
  if (method === 'none') return data
  if (method === 'rc4') return rc4(objectKey(sec, fileKey, ref, false), data)
  const key = objectKey(sec, fileKey, ref, true)
  if (encrypt) {
    const iv = randomBytes(16)
    return concat(iv, await aesCbcEncrypt(key, iv, data))
  }
  if (data.length < 32 || data.length % 16 !== 0) {
    // An empty string is stored as just the IV; anything else malformed is left alone.
    return data.length === 16 ? new Uint8Array(0) : data
  }
  try {
    return await aesCbcDecrypt(key, data.subarray(0, 16), data.subarray(16))
  } catch {
    // Bad padding: keep whatever whole blocks decrypt to.
    return aesCbcDecryptNoPad(key, data.subarray(0, 16), data.subarray(16))
  }
}

const SKIP_STREAM_TYPES = new Set(['XRef'])

function isSignatureDict(dict) {
  return dict.has(PDFName.of('ByteRange')) && dict.has(PDFName.of('Contents'))
}

// Replaces every string inside `obj` (a dict or array, nested) in place.
async function cryptStrings(sec, fileKey, ref, obj, encrypt) {
  if (sec.str === 'none') return
  if (obj instanceof PDFDict) {
    const sig = isSignatureDict(obj)
    for (const [key, value] of obj.entries()) {
      // A signature's /Contents is never encrypted.
      if (sig && key === PDFName.of('Contents')) continue
      const replaced = await cryptValue(sec, fileKey, ref, value, encrypt)
      if (replaced) obj.set(key, replaced)
    }
  } else if (obj instanceof PDFArray) {
    for (let i = 0; i < obj.size(); i++) {
      const replaced = await cryptValue(sec, fileKey, ref, obj.get(i), encrypt)
      if (replaced) obj.set(i, replaced)
    }
  }
}

// Encrypted strings are written as hex; decrypted ones as literal strings,
// like most files store them.
function stringObject(bytes, encrypted) {
  if (encrypted) return PDFHexString.of(toHex(bytes))
  let s = ''
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += '\\' + String.fromCharCode(b)
    else if (b < 32 || b > 126) s += '\\' + b.toString(8).padStart(3, '0')
    else s += String.fromCharCode(b)
  }
  return PDFString.of(s)
}

async function cryptValue(sec, fileKey, ref, value, encrypt) {
  if (value instanceof PDFString || value instanceof PDFHexString) {
    const out = await cryptBytes(sec, fileKey, ref, sec.str, value.asBytes(), encrypt)
    return stringObject(out, encrypt)
  }
  if (value instanceof PDFDict || value instanceof PDFArray) {
    await cryptStrings(sec, fileKey, ref, value, encrypt)
  }
  return null
}

function toHex(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0')
  return s
}

function streamIsIdentityCrypt(dict) {
  const filter = dict.lookup(PDFName.of('Filter'))
  const first = filter instanceof PDFArray ? filter.lookup(0) : filter
  return nameOf(first) === 'Crypt'
}

function skipStream(sec, dict) {
  const type = nameOf(dict.lookup(PDFName.of('Type')))
  if (SKIP_STREAM_TYPES.has(type)) return true
  if (type === 'Metadata' && !sec.encryptMetadata) return true
  return streamIsIdentityCrypt(dict)
}

// Decrypts or encrypts one indirect object. Returns the object to store
// (a stream is replaced; dicts and arrays are changed in place).
async function cryptObject(sec, fileKey, ref, obj, encrypt) {
  if (sec.encRef && ref === sec.encRef) return obj
  if (obj instanceof PDFStream) {
    const dict = obj.dict
    await cryptStrings(sec, fileKey, ref, dict, encrypt)
    if (skipStream(sec, dict)) return obj
    let contents
    if (obj instanceof PDFRawStream) {
      contents = obj.contents
    } else {
      // A generated stream (content stream, flate stream): freeze its bytes.
      contents = obj.getContents()
      obj.updateDict?.()
    }
    const out = await cryptBytes(sec, fileKey, ref, sec.stm, contents, encrypt)
    dict.set(PDFName.of('Length'), PDFNumber.of(out.length))
    return PDFRawStream.of(dict, out)
  }
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    return stringObject(await cryptBytes(sec, fileKey, ref, sec.str, obj.asBytes(), encrypt), encrypt)
  }
  await cryptStrings(sec, fileKey, ref, obj, encrypt)
  return obj
}

// ───────────── Parsing ─────────────

const ENDOBJ = Uint8Array.from('endobj', (c) => c.charCodeAt(0))

// pdf-lib's parser, but each object goes through `transform(ref, obj)` before
// it is stored, and object streams are decrypted before they are unpacked.
// With no `transform`, object streams are stored as they are (pass one, which
// only needs the trailer and the /Encrypt dictionary).
async function parseContext(bytes, transform) {
  const parser = PDFParser.forBytesWithOptions(bytes, Infinity, false, false)
  parser.parseIndirectObject = async function () {
    const ref = this.parseIndirectObjectHeader()
    this.skipWhitespaceAndComments()
    let object = this.parseObject()
    this.skipWhitespaceAndComments()
    this.matchKeyword(ENDOBJ)
    const type = object instanceof PDFRawStream ? nameOf(object.dict.lookup(PDFName.of('Type'))) : null
    if (type === 'XRef') {
      PDFXRefStreamParser.forStream(object).parseIntoContext()
    } else if (type === 'ObjStm' && transform) {
      object = await transform(ref, object)
      await PDFObjectStreamParser.forStream(object, this.shouldWaitForTick).parseIntoContext()
    } else {
      this.context.assign(ref, transform ? await transform(ref, object) : object)
    }
    return ref
  }
  return parser.parseDocument()
}

// A pdf-lib document from a parsed context (PDFDocument.load without the parse).
function documentFromContext(context) {
  return new PDFDocument(context, true, false)
}

// Opens `bytes`. Result:
//   { status: 'plain' }                      not encrypted
//   { status: 'unsupported', reason }        encrypted with something we can't read
//   { status: 'password' }                   `password` does not open it
//   { status: 'ok', bytes, security }        decrypted; security is for encryptPdfBytes
// /Encrypt sits in a trailer or an xref stream dictionary, which are never
// compressed, so a file without the name anywhere is not encrypted.
function mentionsEncrypt(bytes) {
  const needle = [0x2f, 0x45, 0x6e, 0x63, 0x72, 0x79, 0x70, 0x74] // "/Encrypt"
  outer: for (let i = 0; i <= bytes.length - needle.length; i++) {
    if (bytes[i] !== 0x2f) continue
    for (let j = 1; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer
    return true
  }
  return false
}

export async function decryptPdf(bytes, password = '') {
  if (!mentionsEncrypt(bytes)) return { status: 'plain' }
  const first = await parseContext(bytes, null)
  const sec = readSecurity(first)
  if (!sec) return { status: 'plain' }
  if (!sec.supported) {
    const reason = sec.filter && sec.filter !== 'Standard'
      ? 'certificate'
      : 'method'
    return { status: 'unsupported', reason }
  }
  const auth = await authenticate(sec, password)
  if (!auth) return { status: 'password' }
  const { fileKey } = auth
  const context = await parseContext(bytes, (ref, obj) => cryptObject(sec, fileKey, ref, obj, false))
  const encRef = context.trailerInfo.Encrypt
  if (encRef instanceof PDFRef) context.delete(encRef)
  delete context.trailerInfo.Encrypt
  const doc = documentFromContext(context)
  const plain = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false })
  return {
    status: 'ok',
    bytes: plain,
    security: makeSecurity(sec, auth),
  }
}

function makeSecurity(sec, auth) {
  return {
    fileKey: auth.fileKey,
    owner: auth.owner,
    permissions: auth.owner ? { ...FULL_PERMISSIONS } : permissionsFromP(sec.P),
    // What encryptPdfBytes needs to put the same protection back.
    handler: {
      V: sec.V,
      R: sec.R,
      stm: sec.stm,
      str: sec.str,
      encryptMetadata: sec.encryptMetadata,
      // The /Encrypt dictionary and /ID, serialized: the strings in them are
      // never encrypted, so they are copied byte for byte.
      encryptDict: sec.dict.toString(),
      id: sec.idArray ? sec.idArray.toString() : null,
    },
    description: describeSecurity(sec),
  }
}

export function describeSecurity(sec) {
  if (sec.R >= 5) return '256-bit AES'
  if (sec.stm === 'aes128') return '128-bit AES'
  return `${sec.length}-bit RC4`
}

// Copies a serialized PDF object ("<< ... >>" or "[ ... ]") into `context`.
async function parseSerialized(context, text) {
  const doc = await PDFDocument.load(new TextEncoder().encode(
    `%PDF-1.7\n1 0 obj\n${text}\nendobj\ntrailer\n<< /Root 1 0 R >>\n`,
  ), { updateMetadata: false })
  const obj = doc.context.lookup(PDFRef.of(1))
  return obj.clone(context)
}

function rebuildSec(handler) {
  return { R: handler.R, V: handler.V, stm: handler.stm, str: handler.str, encryptMetadata: handler.encryptMetadata, encRef: null }
}

// Encrypts every string and stream of a pdf-lib document in place and adds
// /Encrypt and /ID. Save the document with useObjectStreams: false afterwards,
// because object streams would be written unencrypted.
export async function encryptDocument(doc, security) {
  const { handler, fileKey } = security
  const ctx = doc.context
  const sec = rebuildSec(handler)
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    const out = await cryptObject(sec, fileKey, ref, obj, true)
    if (out !== obj) ctx.assign(ref, out)
  }
  const encDict = await parseSerialized(ctx, handler.encryptDict)
  sec.encRef = ctx.register(encDict)
  ctx.trailerInfo.Encrypt = sec.encRef
  if (handler.id) ctx.trailerInfo.ID = await parseSerialized(ctx, handler.id)
  return doc
}

export const ENCRYPTED_SAVE_OPTIONS = { useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false }

// Plain PDF bytes → the same document protected like the original.
export async function encryptPdfBytes(bytes, security) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false })
  await encryptDocument(doc, security)
  return doc.save(ENCRYPTED_SAVE_OPTIONS)
}

// Encrypts one object for an incremental update (see pdf-incremental.js).
export async function encryptObjectForUpdate(security, ref, obj, encRef) {
  const sec = rebuildSec(security.handler)
  sec.encRef = encRef || null
  return cryptObject(sec, security.fileKey, ref, obj, true)
}
