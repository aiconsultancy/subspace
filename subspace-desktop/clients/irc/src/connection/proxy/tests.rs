use super::{Proxy, STANDARD, authority};
use base64::Engine as _;
use std::{io, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::timeout,
};

const PASSWORD: &str = concat!(
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef",
);
const DESTINATION: &str = "irc.example.invalid:6697";
const LIMIT: Duration = Duration::from_secs(5);

#[tokio::test]
async fn sends_canonical_authority_and_keeps_buffered_tunnel_data() {
    let (tcp, proxy, server) =
        accept_local(b"HTTP/1.1 200 Connection Established\r\n\r\npayload").await;
    let mut stream = timeout(LIMIT, proxy.connect(tcp, DESTINATION))
        .await
        .unwrap()
        .unwrap();
    let mut payload = [0; 7];
    stream.read_exact(&mut payload).await.unwrap();
    assert_eq!(&payload, b"payload");
    server.await.unwrap();
}

#[tokio::test]
async fn refuses_proxy_errors_and_incomplete_headers() {
    for (response, error) in [
        (
            b"HTTP/1.1 403 Forbidden\r\n\r\n".as_slice(),
            io::ErrorKind::ConnectionRefused,
        ),
        (
            b"HTTP/1.1 200 Connection Established\r\n".as_slice(),
            io::ErrorKind::InvalidData,
        ),
    ] {
        let (tcp, proxy, server) = accept_local(response).await;
        let result = timeout(LIMIT, proxy.connect(tcp, DESTINATION))
            .await
            .unwrap();
        assert_eq!(result.unwrap_err().kind(), error);
        server.await.unwrap();
    }
}

#[test]
fn restricts_proxy_inputs_to_exact_safe_authorities() {
    let endpoints = vec![("IRC.Example.Invalid.".to_owned(), 6697)];
    let proxy = Proxy::new(
        "127.0.0.1:9876".parse().unwrap(),
        PASSWORD,
        endpoints.clone(),
    )
    .unwrap();
    assert!(proxy.destinations.contains(DESTINATION));
    assert!(!proxy.destinations.contains("irc.example.invalid:6667"));
    assert!(Proxy::new("192.0.2.42:9876".parse().unwrap(), PASSWORD, endpoints).is_none());
    assert_eq!(authority("irc.example.invalid\r\n", 6697), None);
    assert_eq!(
        authority("2001:db8::1", 6697).as_deref(),
        Some("[2001:db8::1]:6697")
    );
}

async fn accept_local(response: &'static [u8]) -> (TcpStream, Proxy, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = Proxy::new(listener.local_addr().unwrap(), PASSWORD, vec![]).unwrap();
    let tcp = TcpStream::connect(proxy.address).await.unwrap();
    let server = tokio::spawn(async move {
        let (socket, _) = timeout(LIMIT, listener.accept()).await.unwrap().unwrap();
        let mut stream = BufReader::new(socket);
        let request = timeout(LIMIT, headers(&mut stream)).await.unwrap();
        let auth = STANDARD.encode(format!("subspace:{PASSWORD}"));
        assert!(request.starts_with(&format!("CONNECT {DESTINATION} HTTP/1.1\r\n")));
        assert!(request.contains(&format!("Proxy-Authorization: Basic {auth}\r\n")));
        stream.write_all(response).await.unwrap();
    });
    (tcp, proxy, server)
}

async fn headers(stream: &mut BufReader<TcpStream>) -> String {
    let mut headers = String::new();
    loop {
        assert!(stream.read_line(&mut headers).await.unwrap() > 0);
        if headers.ends_with("\r\n\r\n") {
            return headers;
        }
    }
}
