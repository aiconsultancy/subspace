use super::{BoxStream, ConnectError, Timeouts, connect_to};
use crate::model::NetworkConfig;
use std::{
    net::{IpAddr, SocketAddr},
    sync::atomic::Ordering,
    time::Duration,
};
use subspace_client_route::{PrivateCa, Route, Socks5, Socks5Error};
use subspace_proxy_fixture::{
    ATYP_DOMAIN, ATYP_IPV6, Answer, Requests, TlsDestination, socks5_proxy, tls_destination,
    tls_destination_ipv6,
};
use tokio::time::timeout;

const USERNAME: &str = "tsnet";
const PASSWORD: &str = "proxy-password-for-tests";
const HOST: &str = "irc.example.invalid";
const PORT: u16 = 6697;
const LIMIT: Duration = Duration::from_secs(5);

#[tokio::test]
async fn verified_direct_irc_requires_tls_and_the_matching_pinned_root() {
    let destination = tls_destination("127.0.0.1", None).await;
    let other = tls_destination("127.0.0.1", None).await;
    let mut config = config(
        true,
        Route::DirectVerified {
            ca: Some(pinned(&destination)),
        },
    );
    config.host = "127.0.0.1".into();
    config.port = destination.address.port();
    connect(&config).await.unwrap();
    config.route = Route::DirectVerified {
        ca: Some(pinned(&other)),
    };
    assert!(connect(&config).await.is_err());
    config.route = Route::DirectVerified { ca: None };
    let ca_file = write_ca(&destination.ca_pem);
    config.ca_cert = Some(ca_file.path().to_path_buf());
    assert!(matches!(
        connect(&config).await,
        Err(ConnectError::Handshake(_))
    ));
    config.tls = false;
    assert!(matches!(
        connect(&config).await,
        Err(ConnectError::Configuration(_))
    ));
}

#[tokio::test]
async fn verified_direct_irc_connects_to_bracketed_ipv6() {
    let destination = tls_destination_ipv6("::1").await;
    let mut config = config(
        true,
        Route::DirectVerified {
            ca: Some(pinned(&destination)),
        },
    );
    config.host = "[::1]".into();
    config.port = destination.address.port();
    assert!(connect(&config).await.is_ok());
}

#[tokio::test]
async fn each_dial_uses_its_own_route_and_verifies_the_host_name_with_the_pinned_ca() {
    let destination = tls_destination(HOST, None).await;
    let (first, first_requests) =
        proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let (second, second_requests) =
        proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    for (address, handshakes) in [(first, 1), (second, 2)] {
        let config = config(true, route(address, PASSWORD, Some(pinned(&destination))));
        let (_stream, peer) = connect(&config).await.unwrap();
        assert_eq!(
            peer, None,
            "the proxy's address says nothing about the server's"
        );
        timeout(LIMIT, destination.wait_for_handshakes(handshakes))
            .await
            .unwrap();
    }
    for requests in [first_requests, second_requests] {
        assert_eq!(
            *requests.lock().unwrap(),
            vec![(ATYP_DOMAIN, HOST.to_owned(), PORT)]
        );
    }
}

#[tokio::test]
async fn with_a_pinned_ca_the_network_s_ca_file_is_not_read() {
    let destination = tls_destination(HOST, None).await;
    let (address, _) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let mut config = config(true, route(address, PASSWORD, Some(pinned(&destination))));
    config.ca_cert = Some("/nonexistent/subspace-test-ca.pem".into());
    connect(&config).await.unwrap();
}

#[tokio::test]
async fn without_a_pinned_ca_the_network_s_own_ca_file_still_applies() {
    let destination = tls_destination(HOST, None).await;
    let (address, _) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let ca_file = write_ca(&destination.ca_pem);
    let mut config = config(true, route(address, PASSWORD, None));
    config.ca_cert = Some(ca_file.path().to_path_buf());
    connect(&config).await.unwrap();
}

#[tokio::test]
async fn a_bracketed_ipv6_server_is_sent_as_an_address_and_verified_as_one() {
    let destination = tls_destination("::1", None).await;
    let (address, requests) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let mut config = config(true, route(address, PASSWORD, Some(pinned(&destination))));
    config.host = "[::1]".into();
    connect(&config).await.unwrap();
    assert_eq!(
        *requests.lock().unwrap(),
        vec![(ATYP_IPV6, "::1".to_owned(), PORT)]
    );
}

#[tokio::test]
async fn without_a_pinned_ca_a_private_certificate_is_not_trusted() {
    let destination = tls_destination(HOST, None).await;
    let (address, _) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let error = connect(&config(true, route(address, PASSWORD, None)))
        .await
        .err()
        .expect("system trust does not know the test CA");
    assert!(matches!(error, ConnectError::Handshake(_)), "{error}");
}

#[tokio::test]
async fn a_certificate_for_another_host_is_refused() {
    let destination = tls_destination("other.example.invalid", None).await;
    let (address, requests) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let config = config(true, route(address, PASSWORD, Some(pinned(&destination))));
    let error = connect(&config)
        .await
        .err()
        .expect("the name does not match");
    assert!(matches!(error, ConnectError::Handshake(_)), "{error}");
    assert_eq!(requests.lock().unwrap().len(), 1, "it was the certificate");
}

#[tokio::test]
async fn plaintext_or_an_unverified_certificate_is_refused_before_the_proxy_is_used() {
    let destination = tls_destination(HOST, None).await;
    let (address, requests) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let mut unverified = config(true, route(address, PASSWORD, Some(pinned(&destination))));
    unverified.accept_invalid_certs = true;
    for config in [config(false, route(address, PASSWORD, None)), unverified] {
        let error = connect(&config).await.err().expect("refused");
        assert!(matches!(error, ConnectError::Configuration(_)), "{error}");
        assert!(!error.retryable());
    }
    assert!(requests.lock().unwrap().is_empty());
    assert_eq!(destination.handshakes.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn refused_credentials_stop_retries_and_never_reach_the_server() {
    let destination = tls_destination(HOST, None).await;
    let (address, requests) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let config = config(true, route(address, "wrong-proxy-password", None));
    let error = connect(&config).await.err().expect("refused");
    assert!(
        matches!(error, ConnectError::Proxy(Socks5Error::Authentication)),
        "{error}"
    );
    assert!(!error.retryable());
    assert!(!error.to_string().contains("wrong-proxy-password"));
    assert!(requests.lock().unwrap().is_empty());
    assert_eq!(destination.handshakes.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_proxy_that_skips_authentication_is_refused() {
    let destination = tls_destination(HOST, None).await;
    let (address, requests) = proxy(&destination, Answer::NoAuthentication).await;
    let config = config(true, route(address, PASSWORD, Some(pinned(&destination))));
    let error = connect(&config).await.err().expect("refused");
    assert!(
        matches!(error, ConnectError::Proxy(Socks5Error::Protocol)),
        "{error}"
    );
    assert!(!error.retryable());
    assert!(requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_proxy_that_is_not_running_can_be_retried() {
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = closed.local_addr().unwrap();
    drop(closed);
    let error = connect(&config(true, route(address, PASSWORD, None)))
        .await
        .err()
        .expect("nothing listens");
    assert!(
        matches!(error, ConnectError::Proxy(Socks5Error::Unreachable(_))),
        "{error}"
    );
    assert!(error.retryable());
}

async fn proxy(destination: &TlsDestination, answer: Answer) -> (SocketAddr, Requests) {
    let requests = Requests::default();
    let address = socks5_proxy(destination.address, answer, requests.clone()).await;
    (address, requests)
}

fn pinned(destination: &TlsDestination) -> PrivateCa {
    PrivateCa::new(&destination.ca_pem, &destination.ca_fingerprint).unwrap()
}

fn route(address: SocketAddr, password: &str, ca: Option<PrivateCa>) -> Route {
    Route::Socks5 {
        proxy: Socks5::new(address, USERNAME, password).unwrap(),
        ca,
    }
}

fn config(tls: bool, route: Route) -> NetworkConfig {
    let mut config: NetworkConfig = serde_json::from_value(serde_json::json!({
        "id": "private", "host": HOST, "port": PORT, "tls": tls, "nickname": "ada"
    }))
    .unwrap();
    config.route = route;
    config
}

async fn connect(config: &NetworkConfig) -> Result<(BoxStream, Option<IpAddr>), ConnectError> {
    timeout(LIMIT, connect_to(config, Timeouts::default()))
        .await
        .unwrap()
}

fn write_ca(pem: &str) -> tempfile::NamedTempFile {
    let mut file = tempfile::NamedTempFile::new().unwrap();
    std::io::Write::write_all(&mut file, pem.as_bytes()).unwrap();
    file
}

#[test]
fn the_route_is_never_part_of_the_saved_settings() {
    let mut config = config(true, Route::Direct);
    config.route = route("127.0.0.1:1080".parse().unwrap(), PASSWORD, None);
    let saved = serde_json::to_string(&config).unwrap();
    assert!(
        !saved.contains(PASSWORD) && !saved.contains("route"),
        "{saved}"
    );
    let debug = format!("{config:?}");
    assert!(
        !debug.contains(USERNAME) && !debug.contains(PASSWORD),
        "{debug}"
    );
    let read: NetworkConfig = serde_json::from_str(&saved).unwrap();
    assert_eq!(read.route, Route::Direct);
}
