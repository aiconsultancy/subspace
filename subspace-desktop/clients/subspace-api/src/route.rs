//! The API's two transports on a host-supplied SOCKS5 route. Both come from
//! the [`Route`](subspace_client_route::Route) a client was built with, so a
//! client never changes route and the host's next client takes a new one.
//! The handshake is the shared one: credentials only as RFC 1929 bytes, the
//! host name for the proxy to resolve. TLS is the route's own
//! ([`subspace_client_route::tls`]): the pinned CA alone, or system trust
//! that fetches nothing over the network.
pub(crate) mod stream;

use std::{
    io::{Read as _, Write as _},
    net::SocketAddr,
    sync::Arc,
};

use rustls::{ClientConnection, StreamOwned};
use subspace_client_route::{PrivateCa, Socks5, Socks5Error};
use ureq::{
    SendBody,
    config::{Config, ConfigBuilder},
    http::{Request, Uri},
    middleware::MiddlewareNext,
    typestate::AgentScope,
    unversioned::{
        resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver},
        transport::{
            Buffers, ConnectionDetails, Connector, LazyBuffers, NextTimeout, TcpConnector,
            Transport, TransportAdapter,
            time::{Duration, Instant},
        },
    },
};

use crate::{Error, device_client::DeviceFailure};

#[cfg(test)]
mod tests;

const HTTPS_PORT: u16 = 443;

pub(crate) fn direct_agent(
    builder: ConfigBuilder<AgentScope>,
    ca: Option<&PrivateCa>,
) -> Result<ureq::Agent, Error> {
    let (config, tls) = setup(builder, ca)?;
    let connector = TcpConnector::default().chain(Tls(tls));
    Ok(ureq::Agent::with_parts(
        config,
        connector,
        DefaultResolver::default(),
    ))
}

/// The blocking agent for `config` through `proxy`. `config` must have no
/// proxy of its own: every connection goes to `proxy`, and no name is
/// resolved on this device.
pub(crate) fn agent(
    builder: ConfigBuilder<AgentScope>,
    proxy: &Socks5,
    ca: Option<&PrivateCa>,
) -> Result<ureq::Agent, Error> {
    let (config, tls) = setup(builder, ca)?;
    let connector = TcpConnector::default()
        .chain(Handshake(proxy.clone()))
        .chain(Tls(tls));
    Ok(ureq::Agent::with_parts(
        config,
        connector,
        ProxyOnly(proxy.address()),
    ))
}

fn setup(
    builder: ConfigBuilder<AgentScope>,
    ca: Option<&PrivateCa>,
) -> Result<(Config, Arc<rustls::ClientConfig>), Error> {
    let tls = subspace_client_route::tls::client_config(ca).map_err(|_| Error::InvalidRequest)?;
    Ok((builder.proxy(None).https_only(true).build(), Arc::new(tls)))
}

/// `builder` with a first middleware that fails every request at once once
/// `proxy` has refused the route. It runs before the connection pool, so a
/// pooled tunnel does not outlive a refusal, and before any other
/// middleware, so nothing such as a bearer is prepared for a dead route.
pub(crate) fn gated(
    builder: ConfigBuilder<AgentScope>,
    proxy: &Socks5,
) -> ConfigBuilder<AgentScope> {
    let gate = proxy.clone();
    builder.middleware(move |request: Request<SendBody>, next: MiddlewareNext| {
        gate.check().map_err(blocking_error)?;
        next.handle(request)
    })
}

/// What a failed blocking request means: a proxy that refuses the route,
/// which no retry mends, or a network that may come back.
// qual:allow(coupling, deh) reason: "Only the device client's own boxed errors are unwrapped from ureq; other boxed errors keep their mapping."
pub(crate) fn blocking_failure(error: &ureq::Error) -> Error {
    if let ureq::Error::Other(inner) = error
        && let Some(DeviceFailure(error)) = inner.downcast_ref::<DeviceFailure>()
    {
        return *error;
    }
    let root = match error {
        ureq::Error::Io(error) => error
            .get_ref()
            .and_then(|error| subspace_client_route::tls::root_error(error)),
        ureq::Error::Other(error) => subspace_client_route::tls::root_error(error.as_ref()),
        _ => None,
    };
    match root {
        Some(subspace_client_route::tls::RootError::Missing) => return Error::MissingRoot,
        Some(subspace_client_route::tls::RootError::Mismatch) => return Error::RootMismatch,
        None => {}
    }
    if proxy_refused(error) {
        Error::ProxyRefused
    } else {
        Error::Network
    }
}

/// Whether the proxy refused the route, before anything was sent.
pub(crate) fn proxy_refused(error: &ureq::Error) -> bool {
    matches!(error, ureq::Error::Other(error)
        if error.downcast_ref::<Socks5Error>().is_some_and(Socks5Error::refuses_route))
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

/// What is left of the connection's budget, which started when the
/// connection did: opening it to the proxy has already spent some.
fn remaining(details: &ConnectionDetails) -> Result<NextTimeout, ureq::Error> {
    left(details.timeout, details.now, (details.current_time)())
}

fn left(
    mut timeout: NextTimeout,
    started: Instant,
    now: Instant,
) -> Result<NextTimeout, ureq::Error> {
    if let (Duration::Exact(after), Instant::Exact(started), Instant::Exact(now)) =
        (timeout.after, started, now)
    {
        let after = after.saturating_sub(now.saturating_duration_since(started));
        if after.is_zero() {
            return Err(ureq::Error::Timeout(timeout.reason));
        }
        timeout.after = Duration::Exact(after);
    }
    Ok(timeout)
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
        stream.set_timeout(remaining(details)?);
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

/// TLS with the route's own client configuration, in place of ureq's,
/// which offers no way to turn off the system's network fetches. This and
/// [`TlsTransport`] follow ureq 3.5.2's `RustlsConnector` and
/// `RustlsTransport` (src/tls/rustls.rs); check them on a ureq upgrade.
#[derive(Debug)]
struct Tls(Arc<rustls::ClientConfig>);

impl<In: Transport> Connector<In> for Tls {
    type Out = TlsTransport;

    fn connect(
        &self,
        details: &ConnectionDetails,
        chained: Option<In>,
    ) -> Result<Option<TlsTransport>, ureq::Error> {
        let transport = chained.ok_or(ureq::Error::ConnectionFailed)?;
        if !details.needs_tls() {
            return Err(ureq::Error::TlsRequired);
        }
        let host = details.uri.authority().ok_or(ureq::Error::HostNotFound)?;
        let name = subspace_client_route::tls::server_name(host.host())
            .ok_or(ureq::Error::Tls("invalid server name"))?;
        let mut connection = ClientConnection::new(Arc::clone(&self.0), name)?;
        let mut socket = TransportAdapter::new(transport.boxed(), details.current_time.clone());
        socket.set_timeout(remaining(details)?);
        connection.complete_io(&mut socket)?;
        Ok(Some(TlsTransport {
            buffers: LazyBuffers::new(
                details.config.input_buffer_size(),
                details.config.output_buffer_size(),
            ),
            stream: StreamOwned::new(connection, socket),
        }))
    }
}

/// As ureq's own rustls transport, on the route's configuration.
struct TlsTransport {
    buffers: LazyBuffers,
    stream: StreamOwned<ClientConnection, TransportAdapter>,
}

impl std::fmt::Debug for TlsTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TlsTransport").finish_non_exhaustive()
    }
}

impl Transport for TlsTransport {
    fn buffers(&mut self) -> &mut dyn Buffers {
        &mut self.buffers
    }

    fn transmit_output(&mut self, amount: usize, timeout: NextTimeout) -> Result<(), ureq::Error> {
        self.stream.get_mut().set_timeout(timeout);
        let output = &self.buffers.output()[..amount];
        self.stream.write_all(output)?;
        Ok(())
    }

    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, ureq::Error> {
        self.stream.get_mut().set_timeout(timeout);
        let input = self.buffers.input_append_buf();
        let amount = self.stream.read(input)?;
        self.buffers.input_appended(amount);
        Ok(amount > 0)
    }

    fn is_open(&mut self) -> bool {
        self.stream.get_mut().get_mut().is_open()
    }

    fn is_tls(&self) -> bool {
        true
    }
}
