// Wording for password protection, document permissions and digital
// signatures. No DOM here, so the tests can check it directly.

export const PERMISSION_DENIED = {
  assemble: "This document's security settings don't allow pages to be inserted, removed, rotated or reordered.",
  annotate: "This document's security settings don't allow comments or stamps to be added.",
  modify: "This document's security settings don't allow its content to be changed.",
  fillForms: "This document's security settings don't allow form fields to be filled in or signed.",
  print: "This document's security settings don't allow printing.",
  copy: "This document's security settings don't allow copying its text.",
  xfa: 'This is an XFA form. Basic PDF can fill in its fields, but cannot change its pages, add stamps or markup, or recognize text.',
}

const PERMISSION_NAMES = {
  print: 'printing',
  copy: 'copying text',
  modify: 'changing content',
  annotate: 'comments',
  fillForms: 'filling in forms',
  assemble: 'page changes',
}

export function deniedPermissionNames(permissions) {
  if (!permissions) return []
  return Object.keys(PERMISSION_NAMES).filter((k) => permissions[k] === false).map((k) => PERMISSION_NAMES[k])
}

const MDP_TEXT = {
  1: 'no changes are allowed',
  2: 'only form filling and signing are allowed',
  3: 'only form filling, signing and comments are allowed',
}

function signerOf(sig) {
  return sig.check?.signer || sig.name || 'an unknown signer'
}

function listNames(names) {
  const unique = [...new Set(names)]
  if (unique.length <= 1) return unique.join('')
  return unique.slice(0, -1).join(', ') + ' and ' + unique[unique.length - 1]
}

// The banner shown under the toolbar for a protected or signed document, or
// null when there is nothing to say.
export function documentNotice({ security, permissions, docSignatures = [], docMdp }) {
  const parts = []
  if (docSignatures.length) {
    const checks = docSignatures.map((s) => s.check)
    const statuses = checks.map((c) => c?.status)
    const count = docSignatures.length
    const signers = listNames(docSignatures.map(signerOf))
    if (statuses.some((s) => s === 'invalid')) {
      parts.push(count === 1
        ? 'The digital signature in this document is invalid.'
        : 'At least one digital signature in this document is invalid.')
    } else if (checks.some((c) => !c)) {
      parts.push(count === 1 ? 'Checking the digital signature…' : `Checking ${count} digital signatures…`)
    } else if (statuses.every((s) => s === 'valid')) {
      parts.push(`Signed by ${signers}. ${count === 1 ? 'The signature is' : 'All signatures are'} valid.`)
    } else if (statuses.some((s) => s === 'error')) {
      parts.push(`Signed by ${signers}. ${count === 1 ? 'The signature' : 'At least one signature'} could not be checked.`)
    } else {
      parts.push(`Signed by ${signers}. The document has not been altered since it was signed, but the signer's identity is not verified.`)
    }
  }
  if (docMdp) parts.push(`This document is certified: ${MDP_TEXT[docMdp]}.`)
  if (security) {
    const denied = deniedPermissionNames(security.owner ? null : security.permissions)
    if (denied.length) parts.push(`The author restricts ${listNames(denied)}.`)
  }
  return parts.length ? parts.join(' ') : null
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return ''
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return new Date(ms).toISOString()
  }
}

// One entry of the Signatures panel: { status, title, summary, details[] }.
export function describeSignature(sig) {
  const check = sig.check
  const title = signerOf(sig).replace(/^an unknown signer$/, 'Unknown signer') +
    (sig.certification ? ' (certification signature)' : '')
  let status = check?.status || 'pending'
  let summary
  if (!sig.byteRange) {
    status = 'error'
    summary = 'This signature is malformed and cannot be checked.'
  } else if (!check) {
    summary = 'Checking…'
  } else if (status === 'valid') {
    summary = 'The signature is valid: the document has not been altered since it was signed and the signer is trusted.'
  } else if (status === 'unknown') {
    summary = check.intact
      ? `The document has not been altered since it was signed. ${check.problem || "The signer's identity is not verified."}`
      : check.problem || 'This signature could not be checked.'
  } else if (status === 'invalid') {
    summary = `Invalid. ${check.problem || 'The document has been altered or corrupted since it was signed.'}`
  } else {
    summary = `Could not check this signature. ${check.problem || ''}`.trim()
  }
  const details = []
  const when = formatTime(check?.signingTime ?? sig.time)
  if (when) details.push(`Signed ${when}`)
  if (sig.reason) details.push(`Reason: ${sig.reason}`)
  if (sig.location) details.push(`Location: ${sig.location}`)
  if (check?.issuer && !check.selfSigned) details.push(`Certificate issued by ${check.issuer}`)
  if (check?.selfSigned) details.push('Self-signed certificate')
  if (check?.digestAlgorithm) details.push(`Digest: ${check.digestAlgorithm}`)
  if (check?.intact && check.coversWholeFile === false) {
    details.push('The document was changed after this signature was applied (a later revision, such as another signature or form entries).')
  }
  return { status, title, summary, details }
}

// The security paragraph of the Signatures panel.
export function describeSecurity(security, docMdp, emptyFieldCount = 0) {
  const parts = []
  if (security) {
    if (security.owner) {
      parts.push(`Password protected (${security.description}). Opened with the owner password, so nothing is restricted.`)
    } else {
      const denied = deniedPermissionNames(security.permissions)
      parts.push(denied.length
        ? `Password protected (${security.description}). Not allowed: ${denied.join(', ')}.`
        : `Password protected (${security.description}). Nothing is restricted.`)
    }
    parts.push('Saving keeps the same password protection.')
  } else {
    parts.push('This document is not password protected.')
  }
  if (docMdp) parts.push(`Certified: ${MDP_TEXT[docMdp]}.`)
  if (emptyFieldCount) {
    parts.push(emptyFieldCount === 1 ? 'There is 1 unsigned signature field.' : `There are ${emptyFieldCount} unsigned signature fields.`)
  }
  return parts.join(' ')
}

// Asked before a save that has to rebuild a signed document.
export function signatureLossMessage(count) {
  return count === 1
    ? 'This document has a digital signature. Saving these changes will remove it, because only filling in form fields and adding a digital signature keep existing signatures valid. Save anyway?'
    : `This document has ${count} digital signatures. Saving these changes will remove them, because only filling in form fields and adding a digital signature keep existing signatures valid. Save anyway?`
}
