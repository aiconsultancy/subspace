//! TLS trust for verified direct and SOCKS5 routes. Certificate checks do
//! not fetch anything over the network, including on the direct route.
//!
//! - With a pinned CA, only that root is trusted (webpki), as on Desktop's
//!   private route.
//! - Otherwise, on Apple platforms, the system trust store decides, with
//!   network fetching turned off (`SecTrustSetNetworkFetchAllowed`), so no
//!   missing intermediate is fetched and a server that does not send its
//!   whole chain fails rather than leaking a request off the route. No
//!   revocation policy is added; an OCSP response the server staples is
//!   checked offline.
//!   rustls-platform-verifier has no switch for this, so the evaluation is
//!   done here. Elsewhere, where SOCKS5 routes are not used today, the
//!   platform verifier applies.
//!
//! Each verifier checks the original host name or IP address.
use std::sync::Arc;

use rustls::{
    ClientConfig, DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use sha2::{Digest, Sha256};

use crate::PrivateCa;

#[cfg(target_vendor = "apple")]
mod apple;
#[cfg(test)]
mod tests;

/// The server verifier for a verified route: `ca` alone when there is one,
/// otherwise system trust without network fetches, plus `extra_roots`.
pub fn server_verifier(
    ca: Option<&PrivateCa>,
    extra_roots: Vec<CertificateDer<'static>>,
    provider: Arc<CryptoProvider>,
) -> Result<Arc<dyn ServerCertVerifier>, rustls::Error> {
    if let Some(ca) = ca {
        let Some(certificate) = &ca.certificate else {
            return Ok(Arc::new(PresentedRootVerifier {
                fingerprint: ca.fingerprint,
                provider,
            }));
        };
        let mut roots = rustls::RootCertStore::empty();
        roots.add(certificate.clone())?;
        let verifier =
            rustls::client::WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
                .build()
                .map_err(|error| rustls::Error::General(error.to_string()))?;
        return Ok(verifier);
    }
    system_verifier(extra_roots, provider)
}

/// Why a fingerprint-pinned server's presented chain has no matching root.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum RootError {
    #[error("The server did not send a self-signed root certificate")]
    Missing,
    #[error("The server sent a different root certificate")]
    Mismatch,
}

/// Recover the typed root error through I/O and transport wrappers.
// qual:allow(coupling, deh) reason: "Rustls wraps its typed verifier error in OtherError."
pub fn root_error(mut error: &(dyn std::error::Error + 'static)) -> Option<RootError> {
    loop {
        if let Some(rustls::Error::Other(inner)) = error.downcast_ref::<rustls::Error>() {
            return inner.0.downcast_ref::<RootError>().copied();
        }
        error = error.source()?;
    }
}

fn is_self_signed_root(cert: &CertificateDer<'_>) -> bool {
    let Ok((remaining, certificate)) = x509_parser::parse_x509_certificate(cert.as_ref()) else {
        return false;
    };
    remaining.is_empty()
        && certificate.is_ca()
        && certificate.subject() == certificate.issuer()
        && certificate.verify_signature(None).is_ok()
}

#[derive(Debug)]
struct PresentedRootVerifier {
    fingerprint: [u8; crate::ca::FINGERPRINT_BYTES],
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PresentedRootVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let presented: Vec<&CertificateDer<'_>> =
            std::iter::once(end_entity).chain(intermediates).collect();
        let digests: Vec<[u8; crate::ca::FINGERPRINT_BYTES]> = presented
            .iter()
            .map(|cert| Sha256::digest(cert.as_ref()).into())
            .collect();
        let pinned = presented
            .iter()
            .zip(&digests)
            .find(|(_, digest)| **digest == self.fingerprint)
            .map(|(cert, _)| *cert);
        let Some(root) = pinned.filter(|cert| is_self_signed_root(cert)) else {
            let error =
                if pinned.is_some() || presented.iter().any(|cert| is_self_signed_root(cert)) {
                    RootError::Mismatch
                } else {
                    RootError::Missing
                };
            return Err(rustls::Error::Other(rustls::OtherError(Arc::new(error))));
        };
        let mut store = rustls::RootCertStore::empty();
        store.add(root.clone().into_owned())?;
        let verifier = rustls::client::WebPkiServerVerifier::builder_with_provider(
            Arc::new(store),
            Arc::clone(&self.provider),
        )
        .build()
        .map_err(|error| rustls::Error::General(error.to_string()))?;
        let chain: Vec<_> = intermediates
            .iter()
            .filter(|cert| cert.as_ref() != root.as_ref())
            .cloned()
            .collect();
        verifier.verify_server_cert(end_entity, &chain, server_name, ocsp, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            cert,
            signature,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            signature,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

#[cfg(target_vendor = "apple")]
fn system_verifier(
    extra_roots: Vec<CertificateDer<'static>>,
    provider: Arc<CryptoProvider>,
) -> Result<Arc<dyn ServerCertVerifier>, rustls::Error> {
    Ok(Arc::new(apple::OfflineVerifier::new(
        extra_roots,
        provider,
    )?))
}

#[cfg(not(target_vendor = "apple"))]
fn system_verifier(
    extra_roots: Vec<CertificateDer<'static>>,
    provider: Arc<CryptoProvider>,
) -> Result<Arc<dyn ServerCertVerifier>, rustls::Error> {
    Ok(Arc::new(
        rustls_platform_verifier::Verifier::new_with_extra_roots(extra_roots, provider)?,
    ))
}

/// A client configuration with the route's verifier and no client certificate.
pub fn client_config(ca: Option<&PrivateCa>) -> Result<ClientConfig, rustls::Error> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let verifier = server_verifier(ca, Vec::new(), Arc::clone(&provider))?;
    Ok(ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth())
}

/// The TLS name for `host`: a DNS name, or an IP address with or without
/// brackets, as the SOCKS5 request names it.
pub fn server_name(host: &str) -> Option<ServerName<'static>> {
    let bare = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    match bare.parse::<std::net::IpAddr>() {
        Ok(ip) => Some(ServerName::from(ip)),
        Err(_) if bare == host => ServerName::try_from(host.to_owned()).ok(),
        Err(_) => None,
    }
}
