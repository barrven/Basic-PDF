# Password-protected and signed PDFs

**Status:** first increment implemented. This note is "as built"; the list at the end is what is still missing for parity with Adobe Reader.

## Password protection

Files: `src/pdf-crypto.js` (Standard security handler), `src/security-ui.js` (password prompt, banner, Signatures and Security panel), `src/security-text.js` (wording), `openProtected()` / `effectivePermissions()` in `src/pdf-engine.js`, the permission guard in `dispatch()` (`src/state.js`).

- **Opening.** `decryptPdf(bytes, password)` parses the file twice with pdf-lib's parser: once to find `/Encrypt` and `/ID`, then again with every object decrypted as it is read (object streams are decrypted before they are unpacked). The result is saved once as plain bytes, which become `appState.fileBytes`; pdf.js and pdf-lib both work on those. `appState.originalBytes` keeps the file as it was.
- **Supported.** Standard handler R2–R6: RC4 40-bit and 128-bit, RC4 / AES-128 crypt filters (V4), AES-256 (R5 and R6, Algorithm 2.B). The empty password is tried first, so a file with only an owner password opens without a prompt. A password is tried as the owner password first (full rights), then as the user password. Certificate (public-key) security is refused with a message.
- **Crypto.** MD5 and RC4 are implemented in the module; SHA-2 and AES come from WebCrypto. PDF's AES without padding (R6 key derivation and `/UE` / `/OE`) is done by trimming or appending a padding block around WebCrypto's AES-CBC. A signature dictionary's `/Contents` is never encrypted or decrypted.
- **Saving.** `encryptPdfBytes(plain, security)` reloads the output and encrypts every string and stream with the original file key, then writes the original `/Encrypt` dictionary and `/ID` (byte for byte) and saves without object streams. The saved file opens with the same passwords and has the same restrictions.
- **Permissions.** `/P` maps to `{ print, modify, copy, annotate, fillForms, assemble }`. When the user password was used, edits that need a missing permission are refused in `dispatch()` (`permissionFor(action)`), with a toast; form widgets are disabled when filling in is not allowed; print and Insert PDF check first; copying selected document text is blocked. A certification signature's DocMDP level narrows the same set (1: nothing, 2: forms and signing, 3: also comments).
- **Inserting** a protected PDF asks for its password too; its pages take on the open document's protection when saved.

## Signed documents

Files: `src-tauri/src/verify.rs` (`verify_signatures`), `readDocumentSignatures()` / `clearSignatures()` in `src/pdf-signature.js`, `src/pdf-incremental.js`, `canSaveIncrementally()` / `buildIncrementalBytes()` in `src/pdf-engine.js`.

- **Reading.** On open, the AcroForm's `/Sig` fields are listed with their `/ByteRange`, `/Name`, `/Reason`, `/Location`, `/M` and DocMDP level. Unsigned signature fields are counted.
- **Checking.** The renderer sends the original bytes and the byte ranges to the shell. For each signature `verify.rs` takes `/Contents` from the gap between the ranges, parses the CMS `SignedData`, hashes the ranges (SHA-1/256/384/512) and compares that with the signed `messageDigest` (or the embedded digest of `adbe.pkcs7.sha1`), and verifies the signer's signature over the signed attributes (RSA PKCS#1 v1.5, ECDSA P-256 and P-384). On Windows the signer's certificate chain is built against the certificate store (`CertGetCertificateChain`, base policy); elsewhere trust is not checked. Status: `valid` (intact and trusted), `unknown` (intact, signer not verified or certificate outside its validity at signing time), `invalid` (bytes or signature do not match), `error`. A signature whose range ends before the end of the file is reported as followed by later changes.
- **UI.** A banner sums up the checks and any restrictions, with a button to the Signatures and Security panel (also File → Signatures and Security…), which lists each signature with its status and details and describes the document's protection.
- **Incremental save.** When the document has signatures and the only edits are form entries and at most one new digital signature (pages unchanged in order and rotation, no inserted files, no highlights, redactions, markup or picture stamps), the save appends an incremental update to the original bytes: `beginIncrementalUpdate()` loads the document and fingerprints every object, the edits are applied, and `finishIncrementalUpdate()` writes only new or changed objects plus a cross-reference section (a classic table or an xref stream, matching the original) with `/Prev`. In a protected file the appended objects are encrypted with the original key. A new digital signature's stamp image becomes the widget's appearance stream, so the page content is not touched; the shell then signs the whole new file.
- **Other edits** on a signed document ask before saving ("Saving these changes will remove…"); the rebuilt file keeps the signature fields but without their values. A document certified with DocMDP 1 refuses edits.

Tested in `test/security.test.mjs` against qpdf-made fixtures (`test/fixtures/`), and in `verify.rs` against `test/fixtures/two-signers.pdf` (signed by pyHanko with an RSA key, then incrementally with a P-384 key). Incremental output was also checked by hand with `pdfsig` and `qpdf --check`.

## Not done yet

- Timestamps (RFC 3161), revocation (OCSP / CRL) and long-term validation; the Windows trust check is not covered by an automated test.
- RSA-PSS signatures are reported as "could not be checked".
- Analysing what changed after a signature (Acrobat's "permitted changes" list) and FieldMDP field locks.
- Signing an existing empty signature field (a new field is always created), and picture stamps or comments as annotations in an incremental update.
- A "secured" marker in the title bar, and changing or removing a document's password.
- Certificate (public-key) security.
