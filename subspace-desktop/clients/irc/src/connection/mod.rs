//! Opens the transport for an IRC network.

pub(crate) mod proxy;
#[cfg(test)]
mod route_tests;
mod tls;

use std::{io, net::IpAddr, time::Duration};

use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::model::NetworkConfig;
use subspace_client_route::{Route, Socks5Error};

pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}
pub type BoxStream = Box<dyn Stream>;

#[derive(Debug, Clone, Copy)]
pub struct Timeouts {
    pub tcp: Duration,
    pub tls: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self {
            tcp: Duration::from_secs(15),
            tls: Duration::from_secs(15),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ConnectError {
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("{step} timed out after {secs} seconds")]
    Timeout { step: &'static str, secs: u64 },
    #[error("TLS: {0}")]
    Handshake(#[source] io::Error),
    #[error("TLS: {0}")]
    Configuration(String),
    #[error(transparent)]
    Proxy(#[from] Socks5Error),
}

impl ConnectError {
    pub fn retryable(&self) -> bool {
        match self {
            Self::Configuration(_) => false,
            Self::Proxy(error) => error.retryable(),
            _ => true,
        }
    }
}

/// The transport for `config`.
#[cfg(test)]
pub async fn connect(
    config: &NetworkConfig,
    timeouts: Timeouts,
) -> Result<BoxStream, ConnectError> {
    connect_to(config, timeouts).await.map(|(stream, _)| stream)
}

/// The transport for `config` and its TCP peer, after any TLS handshake
/// has verified the server. Private routes always require TLS, so the peer
/// is unknown (`None`) only on a TLS link through a SOCKS5 proxy, which
/// resolves the server's name itself.
pub async fn connect_to(
    config: &NetworkConfig,
    timeouts: Timeouts,
) -> Result<(BoxStream, Option<IpAddr>), ConnectError> {
    let (tcp, peer) =
        timeout(timeouts.tcp, open(config))
            .await
            .map_err(|_| ConnectError::Timeout {
                step: "Connecting",
                secs: timeouts.tcp.as_secs(),
            })??;
    if !config.tls {
        return Ok((tcp, peer));
    }
    let (connector, name) = tls::prepare(config).await?;
    let stream = timeout(timeouts.tls, connector.connect(name, tcp))
        .await
        .map_err(|_| ConnectError::Timeout {
            step: "The TLS handshake",
            secs: timeouts.tls.as_secs(),
        })?
        .map_err(ConnectError::Handshake)?;
    Ok((Box::new(stream), peer))
}

async fn open(config: &NetworkConfig) -> Result<(BoxStream, Option<IpAddr>), ConnectError> {
    if let Route::Socks5 { proxy, .. } = &config.route {
        if !config.tls || config.accept_invalid_certs {
            return Err(ConnectError::Configuration(
                "A private IRC route needs TLS with a verified certificate".into(),
            ));
        }
        let stream = proxy.connect(&config.host, config.port).await?;
        return Ok((Box::new(stream), None));
    }
    if let Route::DirectVerified { .. } = &config.route {
        return open_verified(config).await;
    }
    let proxy = proxy::configured_for(config);
    let tcp = match &proxy {
        Some(_) if !config.tls => {
            return Err(ConnectError::Configuration(
                "Embedded IRC networking requires TLS".into(),
            ));
        }
        Some((proxy, _)) => TcpStream::connect(proxy.address).await?,
        None if proxy::required_for(config) => {
            return Err(ConnectError::Configuration(
                "This fleet has no private IRC route in this profile".into(),
            ));
        }
        None => TcpStream::connect((config.host.as_str(), config.port)).await?,
    };
    tcp.set_nodelay(true)?;
    let peer = tcp.peer_addr()?.ip().to_canonical();
    let stream: BoxStream = match proxy {
        Some((proxy, authority)) => Box::new(proxy.connect(tcp, &authority).await?),
        None => Box::new(tcp),
    };
    Ok((stream, Some(peer)))
}

async fn open_verified(
    config: &NetworkConfig,
) -> Result<(BoxStream, Option<IpAddr>), ConnectError> {
    if !config.tls || config.accept_invalid_certs {
        return Err(ConnectError::Configuration(
            "A verified IRC route needs TLS with a verified certificate".into(),
        ));
    }
    let host = config
        .host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(&config.host);
    let tcp = match host.parse::<IpAddr>() {
        Ok(ip) => TcpStream::connect(std::net::SocketAddr::new(ip, config.port)).await?,
        Err(_) if host == config.host => TcpStream::connect((host, config.port)).await?,
        Err(_) => {
            return Err(ConnectError::Configuration(
                "Invalid bracketed IRC address".into(),
            ));
        }
    };
    tcp.set_nodelay(true)?;
    let peer = tcp.peer_addr()?.ip().to_canonical();
    Ok((Box::new(tcp), Some(peer)))
}
