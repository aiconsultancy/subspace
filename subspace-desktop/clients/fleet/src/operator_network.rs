//! The app-owned transport for explicitly configured operator HTTPS origins.

use std::collections::BTreeSet;
use std::net::SocketAddr;
use std::sync::OnceLock;

use subspace_framework::core::Secret;
use url::Url;

const PROXY_PASSWORD_LENGTH: usize = 64;
const HTTPS_PORT: u16 = 443;

static PROXY: OnceLock<OperatorProxy> = OnceLock::new();

/// An authenticated loopback proxy owned by the running app.
pub struct OperatorProxy {
    address: SocketAddr,
    password: Secret,
    origins: BTreeSet<String>,
    headscale_auth: BTreeSet<String>,
    paired_profile: bool,
}

impl OperatorProxy {
    pub fn address(&self) -> SocketAddr {
        self.address
    }

    pub fn password(&self) -> &Secret {
        &self.password
    }

    fn matches(&self, url: &Url) -> bool {
        operator_origin(url).is_some_and(|origin| self.origins.contains(&origin))
    }

    pub(crate) fn blocking(&self) -> Result<ureq::Proxy, crate::Error> {
        ureq::Proxy::new(&format!(
            "http://subspace:{}@{}",
            self.password.expose(),
            self.address
        ))
        .map_err(|_| crate::Error::Unreachable)
    }

    pub(crate) fn streaming(&'static self) -> reqwest::Proxy {
        let endpoint = format!("http://{}", self.address);
        reqwest::Proxy::custom(move |url| self.matches(url).then(|| endpoint.clone()))
            .basic_auth("subspace", self.password.expose())
    }
}

/// Configures the app-owned proxy once, before the clients and Spaces start.
pub fn configure_operator_proxy(
    address: SocketAddr,
    password: String,
    origins: BTreeSet<String>,
    headscale_auth: BTreeSet<String>,
    paired_profile: bool,
) -> Result<(), crate::Error> {
    validate_proxy(address, &password, &origins, &headscale_auth)?;
    PROXY
        .set(OperatorProxy {
            address,
            password: Secret::new(password),
            origins,
            headscale_auth,
            paired_profile,
        })
        .map_err(|_| crate::Error::Unreachable)
}

/// The proxy for this exact HTTPS origin, when the operator profile lists it.
pub fn operator_proxy(url: &Url) -> Option<&'static OperatorProxy> {
    PROXY.get().filter(|proxy| proxy.matches(url))
}

/// The proxy for a trusted built-in client which selects a fleet at runtime.
pub fn configured_operator_proxy() -> Option<&'static OperatorProxy> {
    PROXY.get()
}

/// Whether the configured fleet gateway authenticates this exact origin over Headscale.
pub fn uses_headscale_service_auth(url: &Url) -> bool {
    PROXY.get().is_some_and(|proxy| {
        operator_origin(url).is_some_and(|origin| proxy.headscale_auth.contains(&origin))
    })
}

/// Whether this profile presents Headscale enrolment for fleet access.
pub fn headscale_service_auth_configured() -> bool {
    PROXY
        .get()
        .is_some_and(|proxy| proxy.paired_profile || !proxy.headscale_auth.is_empty())
}

pub(crate) fn fleet_url_allowed(url: &Url) -> bool {
    PROXY.get().is_none_or(|proxy| proxy.matches(url))
}

pub(crate) fn streaming_proxy() -> Option<reqwest::Proxy> {
    PROXY.get().map(OperatorProxy::streaming)
}

fn validate_proxy(
    address: SocketAddr,
    password: &str,
    origins: &BTreeSet<String>,
    headscale_auth: &BTreeSet<String>,
) -> Result<(), crate::Error> {
    let allowed = headscale_auth.is_subset(origins)
        && address.ip().is_loopback()
        && address.port() != 0
        && password.len() == PROXY_PASSWORD_LENGTH
        && password.bytes().all(|byte| byte.is_ascii_hexdigit());
    allowed.then_some(()).ok_or(crate::Error::Unreachable)
}

fn operator_origin(url: &Url) -> Option<String> {
    (url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default() == Some(HTTPS_PORT))
    .then(|| url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_tls_origin_uses_the_proxy() {
        let proxy = OperatorProxy {
            address: "127.0.0.1:3128".parse().unwrap(),
            password: Secret::new("fixture"),
            origins: BTreeSet::from(["https://fleet.example.com".into()]),
            headscale_auth: BTreeSet::new(),
            paired_profile: false,
        };
        assert!(proxy.matches(&Url::parse("https://fleet.example.com:443/api/v1/fleet").unwrap()));
        for url in [
            "http://fleet.example.com/",
            "https://fleet.example.com:444/",
            "https://fleet.example.com.invalid/",
            "https://elsewhere.example.com/",
            "https://user@fleet.example.com/",
        ] {
            assert!(!proxy.matches(&Url::parse(url).unwrap()), "{url}");
        }
    }
}
