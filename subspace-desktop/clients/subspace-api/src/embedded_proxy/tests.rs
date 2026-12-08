use super::Proxy;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::time::Duration;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    time::timeout,
};

const PASSWORD: &str = concat!(
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef",
);
const DESTINATION: &str = "api.example.invalid:443";
const URL: &str = "https://api.example.invalid/api/v1/updates";
const LIMIT: Duration = Duration::from_secs(5);

#[tokio::test]
async fn both_http_clients_tunnel_the_original_origin_with_basic_auth() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = Proxy::new(listener.local_addr().unwrap(), PASSWORD).unwrap();
    let monitor = tokio::spawn(async move {
        for _ in 0..2 {
            let (socket, _) = timeout(LIMIT, listener.accept()).await.unwrap().unwrap();
            let mut stream = BufReader::new(socket);
            let request = timeout(LIMIT, headers(&mut stream)).await.unwrap();
            let auth = format!("Basic {}", STANDARD.encode(format!("subspace:{PASSWORD}")));
            assert!(request.starts_with(&format!("CONNECT {DESTINATION} HTTP/1.1\r\n")));
            assert!(request.lines().filter_map(|line| line.split_once(':')).any(
                |(name, value)| name.eq_ignore_ascii_case("proxy-authorization")
                    && value.trim() == auth
            ));
            stream
                .write_all(
                    b"HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n",
                )
                .await
                .unwrap();
        }
    });
    let blocking = tokio::task::spawn_blocking(move || {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(LIMIT))
            .proxy(Some(proxy.blocking))
            .build()
            .into();
        agent.get(URL).call().is_err()
    });
    assert!(blocking.await.unwrap());
    let streaming = super::super::live::http_client_with_proxy(Some(proxy.streaming)).unwrap();
    assert!(streaming.get(URL).send().await.is_err());
    monitor.await.unwrap();
}

async fn headers(stream: &mut BufReader<tokio::net::TcpStream>) -> String {
    let mut headers = String::new();
    loop {
        assert!(stream.read_line(&mut headers).await.unwrap() > 0);
        if headers.ends_with("\r\n\r\n") {
            return headers;
        }
    }
}

#[test]
fn nonlocal_or_malformed_proxy_inputs_are_refused() {
    assert!(Proxy::new("192.0.2.42:9876".parse().unwrap(), PASSWORD).is_err());
    assert!(Proxy::new("127.0.0.1:0".parse().unwrap(), PASSWORD).is_err());
    assert!(Proxy::new("127.0.0.1:9876".parse().unwrap(), "bad").is_err());
}

#[test]
fn system_pairing_keeps_https_and_never_follows_redirects() {
    let agent = super::system_pairing_agent();
    assert!(agent.config().https_only());
    assert_eq!(agent.config().max_redirects(), 0);
    assert!(agent.config().proxy().is_none());
}

/// `openssl x509 -in tests/<file>.pem -outform der | shasum -a 256`
const ROOT_FINGERPRINT: &str = "e3d653cf6abb59cf6052d3fe13775597ad4dae368b868ebb36e35754936bbbef";
const OTHER_FINGERPRINT: &str = "94b8db3fa2d62433a1717bc953dac64d82991f707faf76739db8133174975885";
const ROOT: &str = include_str!("../../tests/private-root.pem");
const OTHER: &str = include_str!("../../tests/private-other.pem");

#[test]
fn private_root_fingerprint_is_the_sha256_of_the_trusted_der() {
    assert_eq!(
        super::private_root_fingerprint(ROOT).unwrap(),
        ROOT_FINGERPRINT
    );
    assert_eq!(
        super::private_root_fingerprint(OTHER).unwrap(),
        OTHER_FINGERPRINT
    );
    // The proxy trusts the first certificate in a bundle, so the pin names it too.
    let bundle = format!("{ROOT}{OTHER}");
    assert_eq!(
        super::private_root_fingerprint(&bundle).unwrap(),
        ROOT_FINGERPRINT
    );
}

#[test]
fn malformed_private_roots_have_no_fingerprint() {
    let not_der = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
    for pem in ["", "not a certificate", not_der] {
        assert!(super::private_root_fingerprint(pem).is_err(), "{pem}");
    }
}
