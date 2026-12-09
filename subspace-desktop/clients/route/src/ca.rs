//! A deployment's private root certificate, pinned by its SHA-256 fingerprint.
use std::fmt;

use rustls::pki_types::{CertificateDer, pem::PemObject as _};
use sha2::{Digest as _, Sha256};

pub(crate) const FINGERPRINT_BYTES: usize = 32;
const FINGERPRINT_HEX_BYTES: usize = FINGERPRINT_BYTES * 2;
const HEX_RADIX: u32 = 16;

#[cfg(test)]
mod tests;

/// A pinned root, either supplied as a certificate or identified by the
/// fingerprint in a pairing link.
#[derive(Clone, PartialEq, Eq)]
pub struct PrivateCa {
    pub(crate) certificate: Option<CertificateDer<'static>>,
    pub(crate) fingerprint: [u8; FINGERPRINT_BYTES],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("The private root certificate is invalid or does not match its fingerprint")]
pub struct InvalidCa;

impl PrivateCa {
    /// One PEM certificate that a TLS trust store accepts, whose DER bytes
    /// have the SHA-256 `fingerprint` (64 hexadecimal digits, either case).
    pub fn new(pem: &str, fingerprint: &str) -> Result<Self, InvalidCa> {
        let certificate = CertificateDer::from_pem_slice(pem.as_bytes()).map_err(|_| InvalidCa)?;
        rustls::RootCertStore::empty()
            .add(certificate.clone())
            .map_err(|_| InvalidCa)?;
        let expected = Self::from_fingerprint(fingerprint)?;
        verify_fingerprint(&certificate, expected.fingerprint)?;
        Ok(Self {
            certificate: Some(certificate),
            fingerprint: expected.fingerprint,
        })
    }

    /// A fingerprint whose root must be presented by each TLS server.
    pub fn from_fingerprint(fingerprint: &str) -> Result<Self, InvalidCa> {
        if fingerprint.len() != FINGERPRINT_HEX_BYTES
            || !fingerprint.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(InvalidCa);
        }
        let mut bytes = [0; FINGERPRINT_BYTES];
        let (pairs, _) = fingerprint.as_bytes().as_chunks::<2>();
        for (slot, pair) in bytes.iter_mut().zip(pairs) {
            let pair = std::str::from_utf8(pair).map_err(|_| InvalidCa)?;
            *slot = u8::from_str_radix(pair, HEX_RADIX).map_err(|_| InvalidCa)?;
        }
        Ok(Self {
            certificate: None,
            fingerprint: bytes,
        })
    }
}

fn verify_fingerprint(
    certificate: &CertificateDer<'_>,
    fingerprint: [u8; FINGERPRINT_BYTES],
) -> Result<(), InvalidCa> {
    let actual: [u8; FINGERPRINT_BYTES] = Sha256::digest(certificate).into();
    if actual != fingerprint {
        return Err(InvalidCa);
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

impl fmt::Debug for PrivateCa {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("PrivateCa")
            .field(&hex(&self.fingerprint))
            .finish()
    }
}
