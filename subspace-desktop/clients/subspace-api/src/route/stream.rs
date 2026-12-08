//! The issue update stream on a SOCKS5 route: one HTTP/1.1 connection per
//! stream, through the shared handshake and the route's own TLS. reqwest
//! cannot take a connector of its own, so this path uses hyper, which
//! reqwest is built on.
use std::{net::IpAddr, sync::Arc, time::Duration};

use http_body_util::{BodyExt as _, Empty};
use hyper::{
    Request, Response,
    body::{Bytes, Incoming},
    header::{HOST, HeaderMap, HeaderValue, USER_AGENT},
};
use hyper_util::rt::TokioIo;
use rustls::pki_types::ServerName;
use subspace_client_route::{PrivateCa, Socks5, Socks5Error};
use tokio::time::{Instant, timeout, timeout_at};
use tokio_rustls::TlsConnector;
use url::{Host, Url};

use crate::live::LiveError;

pub(crate) struct Stream {
    proxy: Socks5,
    tls: Arc<rustls::ClientConfig>,
}

/// A response body that fails once `idle` passes without data. The
/// deadline lives here, not in one read, so a caller that abandons reads
/// (as the hub does on every tick) cannot keep a silent stream alive.
pub(crate) struct Body {
    body: Incoming,
    idle: Duration,
    deadline: Instant,
}

impl Stream {
    pub(crate) fn new(proxy: Socks5, ca: Option<&PrivateCa>) -> Result<Self, LiveError> {
        let tls = subspace_client_route::tls::client_config(ca).map_err(|_| LiveError::Network)?;
        Ok(Self {
            proxy,
            tls: Arc::new(tls),
        })
    }

    /// Sends a GET for `url` with `headers`. Setting up the connection has
    /// `connect` to finish, and the response head `idle` to arrive; the
    /// body then has `idle` between pieces of data.
    pub(crate) async fn get(
        &self,
        url: &Url,
        headers: HeaderMap,
        (connect, idle): (Duration, Duration),
    ) -> Result<Response<Body>, LiveError> {
        let (host, name) = destination(url)?;
        let port = url.port_or_known_default().ok_or(LiveError::Refused)?;
        let mut request = Request::get(&url[url::Position::BeforePath..url::Position::AfterQuery])
            .header(
                HOST,
                &url[url::Position::BeforeHost..url::Position::AfterPort],
            )
            .header(
                USER_AGENT,
                HeaderValue::from_static(crate::transport::USER_AGENT),
            )
            .body(Empty::<Bytes>::new())
            .map_err(|_| LiveError::Refused)?;
        request.headers_mut().extend(headers);
        let opened = async {
            let tcp = self.proxy.connect(&host, port).await.map_err(proxy_error)?;
            let tls = TlsConnector::from(Arc::clone(&self.tls))
                .connect(name, tcp)
                .await
                .map_err(|_| LiveError::Network)?;
            hyper::client::conn::http1::handshake(TokioIo::new(tls))
                .await
                .map_err(|_| LiveError::Network)
        };
        let (mut sender, connection) = timeout(connect, opened)
            .await
            .map_err(|_| LiveError::Network)??;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        let response = timeout(idle, sender.send_request(request))
            .await
            .map_err(|_| LiveError::Network)?
            .map_err(|_| LiveError::Network)?;
        Ok(response.map(|body| Body {
            body,
            idle,
            deadline: Instant::now() + idle,
        }))
    }
}

impl Body {
    /// The next piece of data, `None` at the end.
    pub(crate) async fn chunk(&mut self) -> Result<Option<Bytes>, LiveError> {
        loop {
            let frame = timeout_at(self.deadline, self.body.frame())
                .await
                .map_err(|_| LiveError::Network)?;
            match frame {
                None => return Ok(None),
                Some(Err(_)) => return Err(LiveError::Network),
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data() {
                        self.deadline = Instant::now() + self.idle;
                        return Ok(Some(data));
                    }
                }
            }
        }
    }
}

/// The host as the proxy should receive it, and the TLS name to verify: a
/// host name, or an IP address without brackets.
fn destination(url: &Url) -> Result<(String, ServerName<'static>), LiveError> {
    if url.scheme() != "https" {
        return Err(LiveError::Refused);
    }
    let (host, name) = match url.host().ok_or(LiveError::Refused)? {
        Host::Domain(domain) => (
            domain.to_owned(),
            ServerName::try_from(domain.to_owned()).map_err(|_| LiveError::Refused)?,
        ),
        Host::Ipv4(ip) => (ip.to_string(), ServerName::from(IpAddr::V4(ip))),
        Host::Ipv6(ip) => (ip.to_string(), ServerName::from(IpAddr::V6(ip))),
    };
    Ok((host, name))
}

/// A proxy that refuses the route stops the stream until the host supplies
/// a new one; a stream the proxy will never carry stops and gives way to
/// polling; a proxy or server that cannot be reached now may be later.
fn proxy_error(error: Socks5Error) -> LiveError {
    if error.refuses_route() {
        LiveError::ProxyRefused
    } else if error.retryable() {
        LiveError::Network
    } else {
        LiveError::NotCarried
    }
}
