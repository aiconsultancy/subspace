//! The optional app-owned CONNECT transport for exact IRC endpoints.
use std::{
    collections::BTreeSet,
    io,
    net::{IpAddr, SocketAddr},
    sync::OnceLock,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
};

use crate::model::NetworkConfig;
use rustls::pki_types::{CertificateDer, pem::PemObject as _};

#[cfg(test)]
mod tests;

const PROXY_PASSWORD_LENGTH: usize = 64;
const HTTP_STATUS_FIELDS: usize = 3;
const MAX_RESPONSE_BYTES: u64 = 8 * 1024;

static PROXY: OnceLock<Proxy> = OnceLock::new();

pub(super) struct Proxy {
    pub address: SocketAddr,
    authorization: String,
    destinations: BTreeSet<String>,
    private_ca: Option<(String, CertificateDer<'static>)>,
}

/// Installs the app-owned CONNECT endpoint before the IRC runtime starts.
/// Only the product's named TLS networks use it, with their original TLS names.
// qual:api — the product alone publishes its helper and permitted endpoints.
pub fn configure_embedded_proxy(
    proxy: SocketAddr,
    password: &str,
    endpoints: Vec<(String, u16)>,
) -> io::Result<()> {
    configure_embedded_proxy_with_ca(proxy, password, endpoints, None)
}

/// Trusts an installation-local CA for exactly one configured IRC endpoint.
pub fn configure_embedded_proxy_with_ca(
    proxy: SocketAddr,
    password: &str,
    endpoints: Vec<(String, u16)>,
    ca: Option<(&str, u16, &str)>,
) -> io::Result<()> {
    let mut proxy = Proxy::new(proxy, password, endpoints).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid embedded IRC proxy configuration",
        )
    })?;
    if let Some((host, port, pem)) = ca {
        let invalid = || {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid private IRC trust configuration",
            )
        };
        let destination = authority(host, port)
            .filter(|key| proxy.destinations.contains(key))
            .ok_or_else(invalid)?;
        let certificate = CertificateDer::from_pem_slice(pem.as_bytes()).map_err(|_| invalid())?;
        rustls::RootCertStore::empty()
            .add(certificate.clone())
            .map_err(|_| invalid())?;
        proxy.private_ca = Some((destination, certificate));
    }
    PROXY.set(proxy).map_err(|_| {
        io::Error::new(
            io::ErrorKind::AlreadyExists,
            "Embedded IRC proxy is already configured",
        )
    })
}

impl Proxy {
    fn new(address: SocketAddr, password: &str, endpoints: Vec<(String, u16)>) -> Option<Self> {
        if !address.ip().is_loopback() || address.port() == 0 || !valid_password(password) {
            return None;
        }
        let destinations = endpoints
            .into_iter()
            .map(|(host, port)| authority(&host, port))
            .collect::<Option<BTreeSet<_>>>()?;
        Some(Self {
            address,
            authorization: STANDARD.encode(format!("subspace:{password}")),
            destinations,
            private_ca: None,
        })
    }

    pub(super) async fn connect(
        &self,
        mut tcp: TcpStream,
        authority: &str,
    ) -> io::Result<BufReader<TcpStream>> {
        let request = format!(
            "CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\nProxy-Authorization: Basic {}\r\n\r\n",
            self.authorization
        );
        tcp.write_all(request.as_bytes()).await?;
        let mut stream = BufReader::new(tcp);
        accept_response(&mut stream).await?;
        Ok(stream)
    }
}

pub(super) fn configured_for(config: &NetworkConfig) -> Option<(&'static Proxy, String)> {
    let proxy = PROXY.get()?;
    let authority = authority(&config.host, config.port)?;
    proxy
        .destinations
        .contains(&authority)
        .then_some((proxy, authority))
}

pub(super) fn local_ca(config: &NetworkConfig) -> Option<CertificateDer<'static>> {
    let (proxy, authority) = configured_for(config)?;
    let (destination, ca) = proxy.private_ca.as_ref()?;
    (authority == *destination).then(|| ca.clone())
}

pub(super) fn required_for(config: &NetworkConfig) -> bool {
    PROXY.get().is_some()
        && config
            .sasl
            .as_ref()
            .is_some_and(|sasl| sasl.credential.is_some())
}

fn authority(host: &str, port: u16) -> Option<String> {
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    if port == 0 {
        return None;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Some(SocketAddr::new(ip, port).to_string());
    }
    let host = host.trim_end_matches('.');
    let valid = !host.is_empty()
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'));
    valid.then(|| format!("{}:{port}", host.to_ascii_lowercase()))
}

fn valid_password(password: &str) -> bool {
    password.len() == PROXY_PASSWORD_LENGTH
        && password
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

async fn accept_response(stream: &mut BufReader<TcpStream>) -> io::Result<()> {
    let mut response = stream.take(MAX_RESPONSE_BYTES);
    let mut line = Vec::new();
    response.read_until(b'\n', &mut line).await?;
    if !accepted_status(&line) {
        return Err(io::Error::new(
            io::ErrorKind::ConnectionRefused,
            "The embedded IRC proxy refused the connection",
        ));
    }
    loop {
        line.clear();
        response.read_until(b'\n', &mut line).await?;
        if line == b"\r\n" {
            return Ok(());
        }
        if !line.ends_with(b"\r\n") {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid response from the embedded IRC proxy",
            ));
        }
    }
}

fn accepted_status(line: &[u8]) -> bool {
    let Some(line) = line.strip_suffix(b"\r\n") else {
        return false;
    };
    let mut parts = line.splitn(HTTP_STATUS_FIELDS, |byte| *byte == b' ');
    matches!(parts.next(), Some(b"HTTP/1.0" | b"HTTP/1.1")) && parts.next() == Some(b"200")
}
