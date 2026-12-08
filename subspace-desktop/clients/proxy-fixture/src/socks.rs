//! A SOCKS5 server for tests: RFC 1928 with the RFC 1929 username and password.
use std::{
    io,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

const VERSION: u8 = 5;
const METHOD_USERNAME_PASSWORD: u8 = 2;
const METHOD_NONE_ACCEPTABLE: u8 = 0xff;
const AUTH_VERSION: u8 = 1;
const AUTH_SUCCEEDED: u8 = 0;
const AUTH_FAILED: u8 = 1;
const METHOD_NO_AUTHENTICATION: u8 = 0;
pub const ATYP_IPV4: u8 = 1;
pub const ATYP_DOMAIN: u8 = 3;
pub const ATYP_IPV6: u8 = 4;
const REQUEST_HEAD_LENGTH: usize = 4;
const IPV4_LENGTH: usize = 4;
const IPV6_LENGTH: usize = 16;
const PORT_LENGTH: usize = 2;
/// VER, REP (succeeded), RSV, ATYP (IPv4), then the zero bound address and port.
const REPLY_SUCCEEDED: [u8; 10] = [VERSION, 0, 0, ATYP_IPV4, 0, 0, 0, 0, 0, 0];

/// The address type, host and port of each request the proxy accepted.
pub type Requests = Arc<Mutex<Vec<(u8, String, u16)>>>;

/// How the proxy answers a client's offered methods.
#[derive(Clone, Copy)]
pub enum Answer {
    /// Needs this username and password (RFC 1929).
    Credentials(&'static str, &'static str),
    /// Picks "no authentication" whatever the client offered, as a proxy
    /// that ignores credentials would.
    NoAuthentication,
    /// Takes these credentials on the first connection only, then refuses
    /// them, as a proxy whose node restarted would.
    CredentialsOnce(&'static str, &'static str),
    /// Takes these credentials, then answers every request with this
    /// RFC 1928 reply code instead of connecting.
    Replying(&'static str, &'static str, u8),
}

/// A username no client sends, so the proxy refuses whoever asks.
const NOBODY: &str = "\u{0}";

impl Answer {
    fn for_connection(self, index: usize) -> Self {
        match self {
            Self::CredentialsOnce(username, password) if index == 0 => {
                Self::Credentials(username, password)
            }
            Self::CredentialsOnce(..) => Self::Credentials(NOBODY, NOBODY),
            answer => answer,
        }
    }

    fn credentials(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::Credentials(username, password)
            | Self::CredentialsOnce(username, password)
            | Self::Replying(username, password, _) => Some((username, password)),
            Self::NoAuthentication => None,
        }
    }
}

/// A RFC 1928 server that tunnels accepted requests to `destination`.
/// Failed authentication never reaches it.
// qual:api — the client tests point their proxy routes at this fixture.
pub async fn socks5_proxy(
    destination: SocketAddr,
    answer: Answer,
    requests: Requests,
) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let mut index = 0;
        while let Ok((socket, _)) = listener.accept().await {
            let requests = requests.clone();
            let answer = answer.for_connection(index);
            index += 1;
            tokio::spawn(async move {
                let _ = tunnel(socket, destination, answer, requests).await;
            });
        }
    });
    address
}

// qual:allow(complexity, error_handling) reason: "Fixture setup panics on a bad harness, and it runs only in tests."
async fn tunnel(
    mut socket: TcpStream,
    destination: SocketAddr,
    answer: Answer,
    requests: Requests,
) -> io::Result<()> {
    if !authenticate(&mut socket, answer).await? {
        return Ok(());
    }
    let request = read_request(&mut socket).await?;
    requests.lock().unwrap().push(request);
    if let Answer::Replying(_, _, code) = answer {
        let mut reply = REPLY_SUCCEEDED;
        reply[1] = code;
        return socket.write_all(&reply).await;
    }
    socket.write_all(&REPLY_SUCCEEDED).await?;
    let mut upstream = TcpStream::connect(destination).await?;
    tokio::io::copy_bidirectional(&mut socket, &mut upstream).await?;
    Ok(())
}

async fn authenticate(socket: &mut TcpStream, answer: Answer) -> io::Result<bool> {
    let [_, methods] = read_array::<2>(socket).await?;
    let offered = read_bytes(socket, methods.into()).await?;
    let Some((username, password)) = answer.credentials() else {
        socket
            .write_all(&[VERSION, METHOD_NO_AUTHENTICATION])
            .await?;
        return Ok(true);
    };
    if !offered.contains(&METHOD_USERNAME_PASSWORD) {
        socket.write_all(&[VERSION, METHOD_NONE_ACCEPTABLE]).await?;
        return Ok(false);
    }
    socket
        .write_all(&[VERSION, METHOD_USERNAME_PASSWORD])
        .await?;
    let [_version] = read_array::<1>(socket).await?;
    let user = read_field(socket).await?;
    let pass = read_field(socket).await?;
    let accepted = user == username && pass == password;
    let status = if accepted {
        AUTH_SUCCEEDED
    } else {
        AUTH_FAILED
    };
    socket.write_all(&[AUTH_VERSION, status]).await?;
    Ok(accepted)
}

async fn read_request(socket: &mut TcpStream) -> io::Result<(u8, String, u16)> {
    let [_version, _command, _reserved, atyp] = read_array::<REQUEST_HEAD_LENGTH>(socket).await?;
    let host = match atyp {
        ATYP_DOMAIN => read_field(socket).await?,
        ATYP_IPV4 => IpAddr::from(read_array::<IPV4_LENGTH>(socket).await?).to_string(),
        ATYP_IPV6 => IpAddr::from(read_array::<IPV6_LENGTH>(socket).await?).to_string(),
        _ => return Err(io::Error::other("unsupported address type")),
    };
    let port = u16::from_be_bytes(read_array::<PORT_LENGTH>(socket).await?);
    Ok((atyp, host, port))
}

async fn read_field(socket: &mut TcpStream) -> io::Result<String> {
    let [length] = read_array::<1>(socket).await?;
    let value = read_bytes(socket, length.into()).await?;
    String::from_utf8(value).map_err(|_| io::Error::other("invalid field"))
}

async fn read_array<const N: usize>(socket: &mut TcpStream) -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    socket.read_exact(&mut bytes).await?;
    Ok(bytes)
}

async fn read_bytes(socket: &mut TcpStream, length: usize) -> io::Result<Vec<u8>> {
    let mut bytes = vec![0; length];
    socket.read_exact(&mut bytes).await?;
    Ok(bytes)
}
