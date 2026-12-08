//! A deployment's private root certificate, pinned by its SHA-256 fingerprint.
use std::fmt;

use rustls::pki_types::{CertificateDer, pem::PemObject as _};
use sha2::{Digest as _, Sha256};

#[cfg(test)]
mod tests;

/// A root certificate that the host fetched and checked against the
/// fingerprint it was given, such as the `ca` field of a pairing link.
#[derive(Clone, PartialEq, Eq)]
pub struct PrivateCa {
    certificate: CertificateDer<'static>,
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
        if !hex(&Sha256::digest(&certificate)).eq_ignore_ascii_case(fingerprint) {
            return Err(InvalidCa);
        }
        Ok(Self { certificate })
    }

    pub fn certificate(&self) -> &CertificateDer<'static> {
        &self.certificate
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

impl fmt::Debug for PrivateCa {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("PrivateCa")
            .field(&hex(&Sha256::digest(&self.certificate)))
            .finish()
    }
}
