//! TLS trust for a SOCKS5 route. Everything the route carries must go
//! through the proxy, certificate checks included, so the system's trust
//! evaluation must not fetch anything over the network.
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
    ClientConfig,
    client::danger::ServerCertVerifier,
    crypto::CryptoProvider,
    pki_types::{CertificateDer, ServerName},
};

use crate::PrivateCa;

#[cfg(target_vendor = "apple")]
mod apple;
#[cfg(test)]
mod tests;

/// The server verifier for a SOCKS5 route: `ca` alone when there is one,
/// otherwise system trust without network fetches, plus `extra_roots`.
pub fn server_verifier(
    ca: Option<&PrivateCa>,
    extra_roots: Vec<CertificateDer<'static>>,
    provider: Arc<CryptoProvider>,
) -> Result<Arc<dyn ServerCertVerifier>, rustls::Error> {
    if let Some(ca) = ca {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(ca.certificate().clone())?;
        let verifier =
            rustls::client::WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
                .build()
                .map_err(|error| rustls::Error::General(error.to_string()))?;
        return Ok(verifier);
    }
    system_verifier(extra_roots, provider)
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
