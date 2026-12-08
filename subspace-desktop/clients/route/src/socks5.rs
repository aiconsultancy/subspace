//! The client side of a SOCKS5 CONNECT (RFC 1928) that always authenticates
//! with a username and password (RFC 1929). It offers no other method and
//! refuses a proxy that picks one, so the credentials are never skipped. The
//! destination goes to the proxy as given: a host name for the proxy to
//! resolve, or an IP address. The credentials are sent as raw bytes, never
//! in a URL, and never printed.
use std::{
    fmt,
    io::{self, Read, Write},
    net::{IpAddr, SocketAddr},
};

use tokio::{
    io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _},
    net::TcpStream,
};

#[cfg(test)]
mod tests;

const VERSION: u8 = 5;
const USERNAME_PASSWORD: u8 = 2;
const NO_ACCEPTABLE_METHOD: u8 = 0xff;
/// RFC 1929's subnegotiation version.
const AUTH_VERSION: u8 = 1;
const CONNECT: u8 = 1;
const RESERVED: u8 = 0;
const SUCCEEDED: u8 = 0;
const ATYP_IPV4: u8 = 1;
const ATYP_DOMAIN: u8 = 3;
const ATYP_IPV6: u8 = 4;
/// RFC 1929 and RFC 1928 send credentials and host names with a one-byte length.
const MAX_FIELD_BYTES: usize = 255;
const PORT_BYTES: usize = 2;
const IPV4_BYTES: usize = 4;
const IPV6_BYTES: usize = 16;

/// A SOCKS5 proxy on this computer and its credentials.
#[derive(Clone, PartialEq, Eq)]
pub struct Socks5 {
    address: SocketAddr,
    username: Vec<u8>,
    password: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("Invalid SOCKS5 proxy configuration")]
pub struct InvalidProxy;

/// Why a connection through the proxy failed. None of them carries the
/// credentials or the proxy's own text.
#[derive(Debug, thiserror::Error)]
pub enum Socks5Error {
    /// The proxy could not be reached, or the connection to it failed.
    #[error("The SOCKS5 proxy could not be reached: {0}")]
    Unreachable(#[from] io::Error),
    /// The proxy refused the credentials, or would not take any.
    #[error("The SOCKS5 proxy refused its credentials")]
    Authentication,
    /// The proxy could not reach the server, with its RFC 1928 reply code.
    #[error("The SOCKS5 proxy could not reach the server (reply {0})")]
    Destination(u8),
    /// The proxy answered outside RFC 1928 or RFC 1929, or chose a method
    /// other than a username and password.
    #[error("The SOCKS5 proxy sent an invalid reply")]
    Protocol,
    /// The host name or port cannot be sent to a SOCKS5 proxy.
    #[error("The server's address cannot be sent to a SOCKS5 proxy")]
    InvalidDestination,
}

impl Socks5Error {
    /// Whether trying again with the same proxy and credentials may work.
    /// A refusal of the credentials or a broken proxy never mends itself.
    pub fn retryable(&self) -> bool {
        matches!(self, Self::Unreachable(_) | Self::Destination(_))
    }
}

impl Socks5 {
    /// Only a proxy on this computer, so the credentials never cross a
    /// network. Each credential is 1 to 255 bytes.
    pub fn new(address: SocketAddr, username: &str, password: &str) -> Result<Self, InvalidProxy> {
        let valid = |value: &str| (1..=MAX_FIELD_BYTES).contains(&value.len());
        if !address.ip().is_loopback()
            || address.port() == 0
            || !valid(username)
            || !valid(password)
        {
            return Err(InvalidProxy);
        }
        Ok(Self {
            address,
            username: username.as_bytes().to_vec(),
            password: password.as_bytes().to_vec(),
        })
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    /// Opens a connection to `host` and `port` through the proxy.
    pub async fn connect(&self, host: &str, port: u16) -> Result<TcpStream, Socks5Error> {
        let request = Self::request(host, port)?;
        let mut stream = TcpStream::connect(self.address).await?;
        stream.set_nodelay(true)?;
        self.negotiate(&mut stream, &request).await?;
        Ok(stream)
    }

    /// The handshake on a blocking connection to the proxy that the caller
    /// opened, for `host` and `port`.
    pub fn handshake<S: Read + Write>(
        &self,
        stream: &mut S,
        host: &str,
        port: u16,
    ) -> Result<(), Socks5Error> {
        let request = Self::request(host, port)?;
        stream.write_all(&GREETING)?;
        method(read_array(stream)?)?;
        stream.write_all(&self.authentication())?;
        authenticated(read_array(stream)?)?;
        stream.write_all(&request)?;
        let bound = bound_address(read_array(stream)?)?;
        skip_bound(stream, bound)?;
        Ok(())
    }

    async fn negotiate<S: AsyncRead + AsyncWrite + Unpin>(
        &self,
        stream: &mut S,
        request: &[u8],
    ) -> Result<(), Socks5Error> {
        stream.write_all(&GREETING).await?;
        method(read_array_async(stream).await?)?;
        stream.write_all(&self.authentication()).await?;
        authenticated(read_array_async(stream).await?)?;
        stream.write_all(request).await?;
        let bound = bound_address(read_array_async(stream).await?)?;
        skip_bound_async(stream, bound).await?;
        Ok(())
    }

    /// RFC 1929: version, then each credential after its length.
    fn authentication(&self) -> Vec<u8> {
        let mut request = vec![AUTH_VERSION];
        for field in [&self.username, &self.password] {
            request.push(field_length(field));
            request.extend_from_slice(field);
        }
        request
    }

    /// RFC 1928 CONNECT: version, command, reserved, then the address and port.
    fn request(host: &str, port: u16) -> Result<Vec<u8>, Socks5Error> {
        if port == 0 {
            return Err(Socks5Error::InvalidDestination);
        }
        let bare = host
            .strip_prefix('[')
            .and_then(|host| host.strip_suffix(']'))
            .unwrap_or(host);
        let mut request = vec![VERSION, CONNECT, RESERVED];
        match bare.parse::<IpAddr>() {
            Ok(IpAddr::V4(ip)) => {
                request.push(ATYP_IPV4);
                request.extend_from_slice(&ip.octets());
            }
            Ok(IpAddr::V6(ip)) => {
                request.push(ATYP_IPV6);
                request.extend_from_slice(&ip.octets());
            }
            Err(_) if host == bare && (1..=MAX_FIELD_BYTES).contains(&host.len()) => {
                request.push(ATYP_DOMAIN);
                request.push(field_length(host.as_bytes()));
                request.extend_from_slice(host.as_bytes());
            }
            Err(_) => return Err(Socks5Error::InvalidDestination),
        }
        request.extend_from_slice(&port.to_be_bytes());
        Ok(request)
    }
}

/// Version, then the one method offered: a username and password.
const GREETING: [u8; 3] = [VERSION, 1, USERNAME_PASSWORD];

fn method([version, method]: [u8; 2]) -> Result<(), Socks5Error> {
    match (version, method) {
        (VERSION, USERNAME_PASSWORD) => Ok(()),
        (VERSION, NO_ACCEPTABLE_METHOD) => Err(Socks5Error::Authentication),
        _ => Err(Socks5Error::Protocol),
    }
}

fn authenticated([version, status]: [u8; 2]) -> Result<(), Socks5Error> {
    match (version, status) {
        (AUTH_VERSION, SUCCEEDED) => Ok(()),
        (AUTH_VERSION, _) => Err(Socks5Error::Authentication),
        _ => Err(Socks5Error::Protocol),
    }
}

enum Bound {
    /// This many bytes of address and port follow.
    Fixed(usize),
    /// A length byte, then that many bytes of name and the port.
    Domain,
}

/// The reply's version, code, reserved byte and address type.
fn bound_address([version, reply, reserved, atyp]: [u8; 4]) -> Result<Bound, Socks5Error> {
    if version != VERSION || reserved != RESERVED {
        return Err(Socks5Error::Protocol);
    }
    if reply != SUCCEEDED {
        return Err(Socks5Error::Destination(reply));
    }
    match atyp {
        ATYP_IPV4 => Ok(Bound::Fixed(IPV4_BYTES + PORT_BYTES)),
        ATYP_IPV6 => Ok(Bound::Fixed(IPV6_BYTES + PORT_BYTES)),
        ATYP_DOMAIN => Ok(Bound::Domain),
        _ => Err(Socks5Error::Protocol),
    }
}

/// Reads past the address the proxy bound, which the client does not need.
fn skip_bound<S: Read>(stream: &mut S, bound: Bound) -> io::Result<()> {
    let length = match bound {
        Bound::Fixed(length) => length,
        Bound::Domain => {
            let mut length = [0];
            stream.read_exact(&mut length)?;
            usize::from(length[0]) + PORT_BYTES
        }
    };
    stream.read_exact(&mut vec![0; length])
}

async fn skip_bound_async<S: AsyncRead + Unpin>(stream: &mut S, bound: Bound) -> io::Result<()> {
    let length = match bound {
        Bound::Fixed(length) => length,
        Bound::Domain => usize::from(stream.read_u8().await?) + PORT_BYTES,
    };
    stream.read_exact(&mut vec![0; length]).await.map(drop)
}

/// Only called with fields checked to fit, so the length always does.
fn field_length(field: &[u8]) -> u8 {
    u8::try_from(field.len()).unwrap_or(u8::MAX)
}

fn read_array<const N: usize, S: Read>(stream: &mut S) -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    stream.read_exact(&mut bytes)?;
    Ok(bytes)
}

async fn read_array_async<const N: usize, S: AsyncRead + Unpin>(
    stream: &mut S,
) -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    stream.read_exact(&mut bytes).await?;
    Ok(bytes)
}

impl fmt::Debug for Socks5 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Socks5")
            .field("address", &self.address)
            .field("credentials", &"redacted")
            .finish()
    }
}
