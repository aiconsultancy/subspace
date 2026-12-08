//! The API's two transports on a host-supplied SOCKS5 route. Both come from
//! the [`Route`] a client was built with, so a client never changes route
//! and the host's next client takes a new one. The handshake is the shared
//! one: credentials only as RFC 1929 bytes, the host name for the proxy to
//! resolve, and TLS verifying that name against system trust or the pinned CA.
pub(crate) mod stream;

use std::{net::SocketAddr, sync::Arc};

use subspace_client_route::{PrivateCa, Socks5, Socks5Error};
use ureq::{
    config::Config,
    http::Uri,
    tls::{Certificate, RootCerts, TlsConfig},
    unversioned::{
        resolver::{ResolvedSocketAddrs, Resolver},
        transport::{
            ConnectionDetails, Connector, NextTimeout, RustlsConnector, TcpConnector, Transport,
            TransportAdapter,
        },
    },
};

#[cfg(test)]
mod tests;

const HTTPS_PORT: u16 = 443;

/// The blocking agent for `config` through `proxy`. `config` must have no
/// proxy of its own: every connection goes to `proxy`, and no name is
/// resolved on this device.
pub(crate) fn agent(config: Config, proxy: &Socks5) -> ureq::Agent {
    let connector = TcpConnector::default()
        .chain(Handshake(proxy.clone()))
        .chain(RustlsConnector::default());
    ureq::Agent::with_parts(config, connector, ProxyOnly(proxy.address()))
}

/// The blocking agent's trust: the pinned CA alone, or system trust.
pub(crate) fn tls(ca: Option<&PrivateCa>) -> TlsConfig {
    let roots = ca.map_or(RootCerts::PlatformVerifier, |ca| {
        RootCerts::new_with_certs(&[Certificate::from_der(ca.certificate().as_ref()).to_owned()])
    });
    TlsConfig::builder()
        .root_certs(roots)
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .build()
}

/// Every host "resolves" to the proxy, which resolves the real name.
#[derive(Debug)]
struct ProxyOnly(SocketAddr);

impl Resolver for ProxyOnly {
    fn resolve(
        &self,
        _: &Uri,
        _: &Config,
        _: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let mut addresses = self.empty();
        addresses.push(self.0);
        Ok(addresses)
    }
}

/// The SOCKS5 handshake on the TCP connection to the proxy, before TLS.
#[derive(Debug)]
struct Handshake(Socks5);

impl<In: Transport> Connector<In> for Handshake {
    type Out = In;

    fn connect(
        &self,
        details: &ConnectionDetails,
        chained: Option<In>,
    ) -> Result<Option<In>, ureq::Error> {
        let transport = chained.ok_or(ureq::Error::ConnectionFailed)?;
        let mut stream = TransportAdapter::new(transport, details.current_time.clone());
        stream.set_timeout(details.timeout);
        let authority = details.uri.authority().ok_or(ureq::Error::HostNotFound)?;
        // The agent is HTTPS-only.
        let port = authority.port_u16().unwrap_or(HTTPS_PORT);
        self.0
            .handshake(&mut stream, authority.host(), port)
            .map_err(blocking_error)?;
        Ok(Some(stream.into_inner()))
    }
}

/// An I/O failure stays one, timeouts included; the rest keep their type
/// for a caller that needs to tell a refused credential from a lost network.
fn blocking_error(error: Socks5Error) -> ureq::Error {
    match error {
        Socks5Error::Unreachable(error) => ureq::Error::Io(error),
        error => ureq::Error::Other(Box::new(error)),
    }
}
