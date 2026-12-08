//! The product's optional private transport for hosted Subspace API traffic.
use std::{net::SocketAddr, sync::OnceLock};

use sha2::{Digest as _, Sha256};

use crate::{Backend, Error};

#[cfg(test)]
mod tests;

const PROXY_PASSWORD_LENGTH: usize = 64;
const PAIRING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

struct Proxy {
    blocking: ureq::Proxy,
    streaming: reqwest::Proxy,
    ca: Option<rustls::pki_types::CertificateDer<'static>>,
}

static PROXY: OnceLock<Proxy> = OnceLock::new();

/// Installs the app-owned CONNECT endpoint before any API clients start.
/// The destination stays the configured HTTPS origin, including its TLS name.
// qual:api — only the product may publish a running helper at startup.
pub fn configure_embedded_proxy(proxy: SocketAddr, password: &str) -> Result<(), Error> {
    configure_embedded_proxy_with_ca(proxy, password, None)
}

/// Installs private transport and an optional, profile-local server CA.
pub fn configure_embedded_proxy_with_ca(
    proxy: SocketAddr,
    password: &str,
    pem: Option<&str>,
) -> Result<(), Error> {
    crate::backend::require_backend()?;
    let ca = pem.map(private_root).transpose()?;
    if crate::backend() != Backend::Subspace
        || !crate::native::origin().is_some_and(|url| url.scheme() == "https")
    {
        return Err(Error::InvalidRequest);
    }
    PROXY
        .set(Proxy {
            ca,
            ..Proxy::new(proxy, password)?
        })
        .map_err(|_| Error::InvalidRequest)
}

/// The `ca` pin of a pairing link for a profile-local server CA: the SHA-256
/// of the certificate's DER encoding as 64 lowercase hex digits. It names the
/// same certificate that [`configure_embedded_proxy_with_ca`] trusts.
pub fn private_root_fingerprint(pem: &str) -> Result<String, Error> {
    let root = private_root(pem)?;
    Ok(Sha256::digest(root.as_ref())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

/// The first certificate in the PEM, refused unless it can be a trust anchor.
fn private_root(pem: &str) -> Result<rustls::pki_types::CertificateDer<'static>, Error> {
    use rustls::pki_types::pem::PemObject as _;
    let ca = rustls::pki_types::CertificateDer::from_pem_slice(pem.as_bytes())
        .map_err(|_| Error::InvalidRequest)?;
    rustls::RootCertStore::empty()
        .add(ca.clone())
        .map_err(|_| Error::InvalidRequest)?;
    Ok(ca)
}

impl Proxy {
    fn new(proxy: SocketAddr, password: &str) -> Result<Self, Error> {
        if !proxy.ip().is_loopback() || proxy.port() == 0 || !valid_password(password) {
            return Err(Error::InvalidRequest);
        }
        let blocking = ureq::Proxy::new(&format!("http://subspace:{password}@{proxy}"))
            .map_err(|_| Error::InvalidRequest)?;
        let streaming = reqwest::Proxy::https(format!("http://{proxy}"))
            .map_err(|_| Error::InvalidRequest)?
            .basic_auth("subspace", password);
        Ok(Self {
            blocking,
            streaming,
            ca: None,
        })
    }
}

fn valid_password(password: &str) -> bool {
    password.len() == PROXY_PASSWORD_LENGTH
        && password
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub(crate) fn blocking() -> Option<ureq::Proxy> {
    PROXY.get().map(|proxy| proxy.blocking.clone())
}

pub(crate) fn streaming() -> Option<reqwest::Proxy> {
    PROXY.get().map(|proxy| proxy.streaming.clone())
}

pub(crate) fn ca() -> Option<rustls::pki_types::CertificateDer<'static>> {
    PROXY.get().and_then(|proxy| proxy.ca.clone())
}

pub(crate) fn tls() -> ureq::tls::TlsConfig {
    if let Some(ca) = ca() {
        return ureq::tls::TlsConfig::builder()
            .root_certs(ureq::tls::RootCerts::new_with_certs(&[
                ureq::tls::Certificate::from_der(ca.as_ref()).to_owned(),
            ]))
            .build();
    }
    subspace_framework::core::http::agent()
        .config()
        .tls_config()
        .clone()
}

/// Connects the device-enrolment exchange only via the configured private API proxy.
pub fn pairing_agent() -> Result<ureq::Agent, Error> {
    let proxy = blocking().ok_or(Error::InvalidRequest)?;
    Ok(pairing_agent_with(Some(proxy)))
}

/// Connects over a private network configured in the operating system.
pub fn system_pairing_agent() -> ureq::Agent {
    pairing_agent_with(None)
}

fn pairing_agent_with(proxy: Option<ureq::Proxy>) -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(proxy)
        .tls_config(tls())
        .https_only(true)
        .max_redirects(0)
        .timeout_global(Some(PAIRING_TIMEOUT))
        .build()
        .into()
}
