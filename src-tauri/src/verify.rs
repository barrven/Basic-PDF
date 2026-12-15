//! Checks the digital signatures already in a PDF (what Acrobat shows in its
//! Signatures panel).
//!
//! The renderer finds each signature's `/ByteRange` and sends the original file
//! bytes plus those ranges. For each one this module:
//!  - takes `/Contents` from the gap between the two ranges and parses the CMS
//!    (PKCS#7) `SignedData` in it,
//!  - hashes the signed byte ranges and compares that with the signed
//!    `messageDigest` attribute (or the embedded SHA-1 digest of
//!    `adbe.pkcs7.sha1`),
//!  - verifies the signer's signature over the signed attributes with the
//!    public key of the signer's certificate (RSA PKCS#1 v1.5, ECDSA P-256 and
//!    P-384),
//!  - asks the OS whether the signer's certificate chains to a trusted root
//!    (Windows certificate store; elsewhere trust is not checked).
//!
//! Nothing here changes the document.

use cms::cert::CertificateChoices;
use cms::content_info::ContentInfo;
use cms::signed_data::{SignedData, SignerIdentifier, SignerInfo};
use der::asn1::{ObjectIdentifier, OctetString};
use der::{Decode, Encode};
use serde::Serialize;
use sha2::Digest;
use tauri::ipc::{InvokeBody, Request};
use x509_cert::name::Name;
use x509_cert::Certificate;

type CmdResult<T> = Result<T, String>;

const OID_SIGNED_DATA: &str = "1.2.840.113549.1.7.2";
const OID_MESSAGE_DIGEST: &str = "1.2.840.113549.1.9.4";
const OID_SIGNING_TIME: &str = "1.2.840.113549.1.9.5";
const OID_SKI: &str = "2.5.29.14";

#[derive(Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct SignatureCheck {
    /// "valid" (intact, signer trusted), "unknown" (intact, signer not
    /// verified), "invalid" (the signed bytes or the signature do not match),
    /// or "error" (could not be checked).
    pub status: String,
    /// The signed bytes are unchanged and the signature matches the certificate.
    pub intact: bool,
    /// The signature covers the file up to its end (no later revisions).
    pub covers_whole_file: bool,
    /// Length of the revision this signature signs (end of its second range).
    pub signed_length: u64,
    pub signer: String,
    pub issuer: String,
    /// Signing time from the signed attributes, ms since 1970 (None if absent).
    pub signing_time: Option<i64>,
    pub not_before: Option<i64>,
    pub not_after: Option<i64>,
    pub self_signed: bool,
    /// Some(true) when the OS trusts the signer's certificate chain; None when
    /// trust was not checked.
    pub trusted: Option<bool>,
    /// The certificate was within its validity period at the signing time.
    pub cert_valid_at_signing: bool,
    pub digest_algorithm: String,
    /// Plain-language reason when status is not "valid".
    pub problem: Option<String>,
}

fn oid(s: &str) -> ObjectIdentifier {
    ObjectIdentifier::new_unwrap(s)
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn common_name(name: &Name) -> String {
    let text = name.to_string();
    for part in text.split(',') {
        if let Some(cn) = part.trim().strip_prefix("CN=") {
            return cn.to_string();
        }
    }
    text
}

// ---------------------------------------------------------------- hashing --

#[derive(Clone, Copy, Debug, PartialEq)]
enum Hash {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

impl Hash {
    fn from_oid(o: &ObjectIdentifier) -> Option<Hash> {
        Some(match o.to_string().as_str() {
            "1.3.14.3.2.26" => Hash::Sha1,
            "2.16.840.1.101.3.4.2.1" => Hash::Sha256,
            "2.16.840.1.101.3.4.2.2" => Hash::Sha384,
            "2.16.840.1.101.3.4.2.3" => Hash::Sha512,
            // sha*WithRSAEncryption / ecdsa-with-SHA* used as a digest algorithm
            "1.2.840.113549.1.1.5" | "1.2.840.10045.4.1" => Hash::Sha1,
            "1.2.840.113549.1.1.11" | "1.2.840.10045.4.3.2" => Hash::Sha256,
            "1.2.840.113549.1.1.12" | "1.2.840.10045.4.3.3" => Hash::Sha384,
            "1.2.840.113549.1.1.13" | "1.2.840.10045.4.3.4" => Hash::Sha512,
            _ => return None,
        })
    }

    fn name(self) -> &'static str {
        match self {
            Hash::Sha1 => "SHA-1",
            Hash::Sha256 => "SHA-256",
            Hash::Sha384 => "SHA-384",
            Hash::Sha512 => "SHA-512",
        }
    }

    fn digest(self, parts: &[&[u8]]) -> Vec<u8> {
        fn run<D: Digest>(parts: &[&[u8]]) -> Vec<u8> {
            let mut h = D::new();
            for p in parts {
                h.update(p);
            }
            h.finalize().to_vec()
        }
        match self {
            Hash::Sha1 => run::<sha1::Sha1>(parts),
            Hash::Sha256 => run::<sha2::Sha256>(parts),
            Hash::Sha384 => run::<sha2::Sha384>(parts),
            Hash::Sha512 => run::<sha2::Sha512>(parts),
        }
    }
}

// -------------------------------------------------------------- signature --

fn verify_rsa(spki_der: &[u8], hash: Hash, hashed: &[u8], sig: &[u8]) -> Result<(), String> {
    use rsa::pkcs8::DecodePublicKey;
    use rsa::Pkcs1v15Sign;
    let key = rsa::PublicKey::from_public_key_der(spki_der).map_err(|e| e.to_string())?;
    let scheme = match hash {
        Hash::Sha1 => Pkcs1v15Sign::new::<sha1::Sha1>(),
        Hash::Sha256 => Pkcs1v15Sign::new::<sha2::Sha256>(),
        Hash::Sha384 => Pkcs1v15Sign::new::<sha2::Sha384>(),
        Hash::Sha512 => Pkcs1v15Sign::new::<sha2::Sha512>(),
    };
    key.verify(scheme, hashed, sig).map_err(|e| e.to_string())
}

fn verify_ecdsa(spki_der: &[u8], hashed: &[u8], sig: &[u8]) -> Result<(), String> {
    use p256::pkcs8::DecodePublicKey;
    use signature::hazmat::PrehashVerifier;
    if let Ok(key) = p256::ecdsa::VerifyingKey::from_public_key_der(spki_der) {
        let sig = p256::ecdsa::DerSignature::try_from(sig).map_err(|e| e.to_string())?;
        return key.verify_prehash(hashed, &sig).map_err(|e| e.to_string());
    }
    if let Ok(key) = p384::ecdsa::VerifyingKey::from_public_key_der(spki_der) {
        let sig = p384::ecdsa::DerSignature::try_from(sig).map_err(|e| e.to_string())?;
        return key.verify_prehash(hashed, &sig).map_err(|e| e.to_string());
    }
    Err("unsupported elliptic curve".into())
}

/// Verifies `sig` over `message` with the certificate's public key.
fn verify_signature(cert: &Certificate, sig_alg: &ObjectIdentifier, hash: Hash, message: &[u8], sig: &[u8]) -> Result<(), String> {
    let spki = cert.tbs_certificate().subject_public_key_info();
    let spki_der = spki.to_der().map_err(|e| e.to_string())?;
    let key_alg = spki.algorithm.oid.to_string();
    // The signature algorithm may name its own hash (sha256WithRSAEncryption).
    let hash = match sig_alg.to_string().as_str() {
        "1.2.840.113549.1.1.1" | "1.2.840.10045.2.1" => hash,
        other => Hash::from_oid(&oid(other)).unwrap_or(hash),
    };
    let hashed = hash.digest(&[message]);
    match key_alg.as_str() {
        "1.2.840.113549.1.1.1" => verify_rsa(&spki_der, hash, &hashed, sig),
        "1.2.840.10045.2.1" => verify_ecdsa(&spki_der, &hashed, sig),
        "1.2.840.113549.1.1.10" => Err("RSA-PSS signatures are not supported yet".into()),
        other => Err(format!("unsupported key type {other}")),
    }
}

fn find_signer_cert<'a>(certs: &'a [Certificate], sid: &SignerIdentifier) -> Option<&'a Certificate> {
    certs.iter().find(|c| match sid {
        SignerIdentifier::IssuerAndSerialNumber(ias) => {
            c.tbs_certificate().issuer() == &ias.issuer && c.tbs_certificate().serial_number() == &ias.serial_number
        }
        SignerIdentifier::SubjectKeyIdentifier(ski) => c
            .tbs_certificate()
            .extensions()
            .map(|exts| {
                exts.iter().any(|e| {
                    e.extn_id == oid(OID_SKI)
                        && OctetString::from_der(e.extn_value.as_bytes())
                            .map(|v| v.as_bytes() == ski.0.as_bytes())
                            .unwrap_or(false)
                })
            })
            .unwrap_or(false),
    })
}

fn attr_value<'a>(si: &'a SignerInfo, attr_oid: &str) -> Option<&'a der::Any> {
    let want = oid(attr_oid);
    si.signed_attrs.as_ref()?.iter().find(|a| a.oid == want).and_then(|a| a.values.iter().next())
}

// ----------------------------------------------------------------- bytes --

fn hex_decode(text: &[u8]) -> Option<Vec<u8>> {
    let digits: Vec<u8> = text.iter().copied().filter(|b| !b.is_ascii_whitespace()).collect();
    let mut out = Vec::with_capacity(digits.len() / 2 + 1);
    let val = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    for pair in digits.chunks(2) {
        let hi = val(pair[0])?;
        let lo = if pair.len() > 1 { val(pair[1])? } else { 0 };
        out.push(hi << 4 | lo);
    }
    Some(out)
}

/// The DER value at the start of `bytes` without the zero padding after it.
fn der_prefix(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 2 {
        return None;
    }
    let first = bytes[1] as usize;
    let (len, header) = if first < 0x80 {
        (first, 2)
    } else {
        let n = first & 0x7f;
        if n == 0 || n > 4 || bytes.len() < 2 + n {
            return None;
        }
        let mut len = 0usize;
        for b in &bytes[2..2 + n] {
            len = (len << 8) | *b as usize;
        }
        (len, 2 + n)
    };
    bytes.get(..header + len)
}

// ------------------------------------------------------------------ check --

/// Checks one signature. `range` is the signature's /ByteRange.
pub fn check_signature(pdf: &[u8], range: &[u64; 4]) -> SignatureCheck {
    let mut out = SignatureCheck { status: "error".into(), ..Default::default() };
    if let Err(problem) = check_into(pdf, range, &mut out) {
        if out.status == "error" || out.status.is_empty() {
            out.status = "error".into();
        }
        out.problem = Some(problem);
    }
    out
}

fn invalid(out: &mut SignatureCheck, why: &str) -> Result<(), String> {
    out.status = "invalid".into();
    out.intact = false;
    Err(why.into())
}

fn check_into(pdf: &[u8], range: &[u64; 4], out: &mut SignatureCheck) -> Result<(), String> {
    let [a, b, c, d] = range.map(|v| v as usize);
    let end = c.checked_add(d).ok_or("bad byte range")?;
    if a != 0 || b == 0 || c < b || end > pdf.len() {
        return invalid(out, "The signature's byte range does not match this file.");
    }
    out.signed_length = end as u64;
    out.covers_whole_file = end == pdf.len();

    // The gap is the /Contents hex string, angle brackets included.
    let gap = &pdf[b..c];
    let inner = gap
        .strip_prefix(b"<")
        .and_then(|g| g.strip_suffix(b">"))
        .ok_or("The signature's byte range does not match this file.")?;
    let raw = hex_decode(inner).ok_or("The signature value is not readable.")?;
    let der = der_prefix(&raw).ok_or("The signature value is not readable.")?;

    let info = ContentInfo::from_der(der).map_err(|_| "The signature value is not a CMS signature.".to_string())?;
    if info.content_type != oid(OID_SIGNED_DATA) {
        return Err("The signature value is not a CMS signature.".into());
    }
    let sd: SignedData = info.content.decode_as().map_err(|_| "The signature value is not a CMS signature.".to_string())?;
    let si = sd.signer_infos.0.iter().next().ok_or("The signature has no signer.")?;
    let certs: Vec<Certificate> = sd
        .certificates
        .as_ref()
        .map(|set| {
            set.0
                .iter()
                .filter_map(|c| match c {
                    CertificateChoices::Certificate(cert) => Some(cert.clone()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    let cert = find_signer_cert(&certs, &si.sid).ok_or("The signer's certificate is not in the signature.")?;
    let tbs = cert.tbs_certificate();
    out.signer = common_name(tbs.subject());
    out.issuer = common_name(tbs.issuer());
    out.self_signed = tbs.subject() == tbs.issuer();
    let nb = tbs.validity().not_before.to_unix_duration().as_millis() as i64;
    let na = tbs.validity().not_after.to_unix_duration().as_millis() as i64;
    out.not_before = Some(nb);
    out.not_after = Some(na);

    let hash = Hash::from_oid(&si.digest_alg.oid).ok_or("The signature uses an unsupported digest algorithm.")?;
    out.digest_algorithm = hash.name().into();

    let range_digest = hash.digest(&[&pdf[..b], &pdf[c..end]]);
    // adbe.pkcs7.sha1: the signed content is the SHA-1 digest of the ranges.
    let content_digest = match &sd.encap_content_info.econtent {
        Some(econtent) => {
            let embedded = econtent
                .decode_as::<OctetString>()
                .map(|o| o.as_bytes().to_vec())
                .unwrap_or_else(|_| econtent.value().to_vec());
            if embedded != Hash::Sha1.digest(&[&pdf[..b], &pdf[c..end]]) && embedded != range_digest {
                return invalid(out, "The document has been altered or corrupted since it was signed.");
            }
            hash.digest(&[&embedded])
        }
        None => range_digest,
    };

    let signed_message = match &si.signed_attrs {
        Some(attrs) => {
            let md = attr_value(si, OID_MESSAGE_DIGEST).ok_or("The signature has no message digest.")?;
            let md = md.decode_as::<OctetString>().map_err(|_| "The signature has no message digest.".to_string())?;
            if md.as_bytes() != content_digest.as_slice() {
                return invalid(out, "The document has been altered or corrupted since it was signed.");
            }
            if let Some(t) = attr_value(si, OID_SIGNING_TIME) {
                if let Ok(time) = t.decode_as::<x509_cert::time::Time>() {
                    out.signing_time = Some(time.to_unix_duration().as_millis() as i64);
                }
            }
            attrs.to_der().map_err(|e| e.to_string())?
        }
        None => match &sd.encap_content_info.econtent {
            Some(e) => e.decode_as::<OctetString>().map(|o| o.as_bytes().to_vec()).unwrap_or_default(),
            None => pdf[..b].iter().chain(pdf[c..end].iter()).copied().collect(),
        },
    };

    if let Err(e) = verify_signature(cert, &si.signature_algorithm.oid, hash, &signed_message, si.signature.as_bytes()) {
        if e.contains("not supported") || e.contains("unsupported") {
            out.status = "unknown".into();
            return Err(format!("This signature could not be checked: {e}."));
        }
        return invalid(out, "The signature does not match the signer's certificate.");
    }
    out.intact = true;

    let at = out.signing_time.unwrap_or_else(now_millis);
    out.cert_valid_at_signing = nb <= at && at <= na;
    out.trusted = trust::check(cert, &certs);

    if !out.cert_valid_at_signing {
        out.status = "unknown".into();
        out.problem = Some("The signer's certificate was not valid at the signing time.".into());
    } else if out.trusted == Some(true) {
        out.status = "valid".into();
    } else {
        out.status = "unknown".into();
        out.problem = Some(if out.self_signed {
            "The signer's identity is not verified: the certificate is self-signed.".into()
        } else {
            "The signer's identity is not verified: the certificate does not chain to a trusted root.".into()
        });
    }
    Ok(())
}

// ------------------------------------------------------------------ trust --

#[cfg(windows)]
mod trust {
    use der::Encode;
    use windows::Win32::Security::Cryptography::*;
    use x509_cert::Certificate;

    /// Builds the chain with the Windows certificate store (plus the
    /// certificates carried in the signature) and checks the base policy.
    pub fn check(cert: &Certificate, extra: &[Certificate]) -> Option<bool> {
        let leaf = cert.to_der().ok()?;
        unsafe {
            let store = CertOpenStore(
                CERT_STORE_PROV_MEMORY,
                CERT_QUERY_ENCODING_TYPE(0),
                HCRYPTPROV_LEGACY::default(),
                CERT_OPEN_STORE_FLAGS(0),
                None,
            )
            .ok()?;
            for c in extra {
                if let Ok(der) = c.to_der() {
                    let _ = CertAddEncodedCertificateToStore(
                        store,
                        X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
                        &der,
                        CERT_STORE_ADD_ALWAYS,
                        None,
                    );
                }
            }
            let ctx = CertCreateCertificateContext(X509_ASN_ENCODING | PKCS_7_ASN_ENCODING, &leaf);
            if ctx.is_null() {
                let _ = CertCloseStore(store, 0);
                return None;
            }
            let para = CERT_CHAIN_PARA { cbSize: std::mem::size_of::<CERT_CHAIN_PARA>() as u32, ..Default::default() };
            let mut chain: *mut CERT_CHAIN_CONTEXT = std::ptr::null_mut();
            let built = CertGetCertificateChain(None, ctx, None, store, &para, 0, None, &mut chain).is_ok();
            let mut trusted = None;
            if built && !chain.is_null() {
                let policy_para = CERT_CHAIN_POLICY_PARA {
                    cbSize: std::mem::size_of::<CERT_CHAIN_POLICY_PARA>() as u32,
                    ..Default::default()
                };
                let mut status = CERT_CHAIN_POLICY_STATUS {
                    cbSize: std::mem::size_of::<CERT_CHAIN_POLICY_STATUS>() as u32,
                    ..Default::default()
                };
                let ok = CertVerifyCertificateChainPolicy(CERT_CHAIN_POLICY_BASE, chain, &policy_para, &mut status).as_bool();
                trusted = Some(ok && status.dwError == 0);
                CertFreeCertificateChain(chain);
            }
            let _ = CertFreeCertificateContext(Some(ctx));
            let _ = CertCloseStore(store, 0);
            trusted
        }
    }
}

#[cfg(not(windows))]
mod trust {
    use x509_cert::Certificate;
    pub fn check(_cert: &Certificate, _extra: &[Certificate]) -> Option<bool> {
        None
    }
}

// --------------------------------------------------------------- command --

/// Body: the original file bytes. Header `x-byte-ranges`: JSON array of
/// `[a, b, c, d]` byte ranges, one per signature, in document order.
#[tauri::command(async)]
pub fn verify_signatures(request: Request<'_>) -> CmdResult<Vec<SignatureCheck>> {
    let ranges = request
        .headers()
        .get("x-byte-ranges")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing x-byte-ranges header")?;
    let ranges: Vec<[u64; 4]> = serde_json::from_str(ranges).map_err(|e| format!("byte ranges: {e}"))?;
    let InvokeBody::Raw(pdf) = request.body() else {
        return Err("verify_signatures expects a raw byte body".into());
    };
    Ok(ranges.iter().map(|r| check_signature(pdf, r)).collect())
}

// ------------------------------------------------------------------ tests --

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signing::tests_support::{placeholder_pdf, sign_with_new_identity};

    fn byte_range_of(pdf: &[u8]) -> [u64; 4] {
        let text = String::from_utf8_lossy(pdf);
        let start = text.find("/ByteRange [").unwrap() + "/ByteRange [".len();
        let end = start + text[start..].find(']').unwrap();
        let nums: Vec<u64> = text[start..end].split_whitespace().map(|n| n.parse().unwrap()).collect();
        [nums[0], nums[1], nums[2], nums[3]]
    }

    #[test]
    fn intact_self_signed_signature_is_unverified_identity() {
        let signed = sign_with_new_identity(&placeholder_pdf());
        let check = check_signature(&signed, &byte_range_of(&signed));
        assert!(check.intact, "{check:?}");
        assert_eq!(check.signer, "Test Signer");
        assert!(check.self_signed);
        assert!(check.covers_whole_file);
        assert_eq!(check.digest_algorithm, "SHA-256");
        assert!(check.signing_time.is_some());
        assert!(check.cert_valid_at_signing);
        // A fresh self-signed certificate is never trusted by the OS.
        assert_eq!(check.status, "unknown");
    }

    #[test]
    fn altered_bytes_make_the_signature_invalid() {
        let mut signed = sign_with_new_identity(&placeholder_pdf());
        let range = byte_range_of(&signed);
        // Flip a byte inside the signed part (the header comment).
        signed[2] ^= 1;
        let check = check_signature(&signed, &range);
        assert_eq!(check.status, "invalid");
        assert!(!check.intact);
    }

    #[test]
    fn appended_revision_is_reported_but_still_intact() {
        let mut signed = sign_with_new_identity(&placeholder_pdf());
        let range = byte_range_of(&signed);
        signed.extend_from_slice(b"\n% a later incremental update\n");
        let check = check_signature(&signed, &range);
        assert!(check.intact);
        assert!(!check.covers_whole_file);
    }

    #[test]
    fn garbage_contents_is_an_error_not_a_panic() {
        let pdf = b"%PDF-1.7\n<< /ByteRange [0 10 20 5] /Contents <00112233> >>\n%%EOF".to_vec();
        let check = check_signature(&pdf, &[0, 10, 20, 5]);
        assert_ne!(check.status, "valid");
        assert!(!check.intact);
        let check = check_signature(&pdf, &[0, 10, 2000, 5]);
        assert_eq!(check.status, "invalid");
    }

    fn ranges_of(pdf: &[u8]) -> Vec<[u64; 4]> {
        let text = String::from_utf8_lossy(pdf);
        let mut out = Vec::new();
        let mut rest = &text[..];
        while let Some(i) = rest.find("/ByteRange") {
            rest = &rest[i + "/ByteRange".len()..];
            let open = rest.find('[').unwrap();
            let close = rest.find(']').unwrap();
            let nums: Vec<u64> = rest[open + 1..close].split_whitespace().map(|n| n.parse().unwrap()).collect();
            out.push([nums[0], nums[1], nums[2], nums[3]]);
        }
        out.sort_by_key(|r| r[2] + r[3]);
        out
    }

    // test/fixtures/two-signers.pdf: signed by pyHanko with an RSA key
    // (adbe.pkcs7.detached, SHA-256), then incrementally by a P-384 key
    // (ETSI.CAdES.detached, SHA-384). Both self-signed.
    #[test]
    fn checks_signatures_made_by_another_tool() {
        let pdf = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../test/fixtures/two-signers.pdf")).unwrap();
        let ranges = ranges_of(&pdf);
        assert_eq!(ranges.len(), 2);
        let first = check_signature(&pdf, &ranges[0]);
        assert!(first.intact, "{first:?}");
        assert_eq!(first.signer, "RSA Fixture Signer");
        assert_eq!(first.digest_algorithm, "SHA-256");
        assert!(!first.covers_whole_file);
        let second = check_signature(&pdf, &ranges[1]);
        assert!(second.intact, "{second:?}");
        assert_eq!(second.signer, "P384 Fixture Signer");
        assert_eq!(second.digest_algorithm, "SHA-384");
        assert!(second.covers_whole_file);

        // Change one byte of the first revision: both signatures cover it.
        let mut tampered = pdf.clone();
        tampered[200] ^= 0x20;
        assert_eq!(check_signature(&tampered, &ranges[0]).status, "invalid");
        assert_eq!(check_signature(&tampered, &ranges[1]).status, "invalid");
    }

    #[test]
    fn der_prefix_strips_padding() {
        let bytes = [0x30, 0x03, 1, 2, 3, 0, 0, 0];
        assert_eq!(der_prefix(&bytes).unwrap(), &bytes[..5]);
        let long = [0x30, 0x81, 0x02, 9, 9, 0, 0];
        assert_eq!(der_prefix(&long).unwrap(), &long[..5]);
    }
}
