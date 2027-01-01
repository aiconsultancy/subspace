use std::{collections::BTreeSet, net::SocketAddr, sync::atomic::Ordering, time::Duration};

use subspace_client_route::{PrivateCa, Route, Socks5};
use subspace_proxy_fixture::{
    ATYP_DOMAIN, ATYP_IPV6, Answer, Requests, TlsDestination, socks5_proxy, tls_destination,
    tls_destination_with_root,
};
use tokio::time::timeout;

use crate::live::{self, LiveError};

mod refusal;
mod timing;

const USERNAME: &str = "tsnet";
const PASSWORD: &str = "proxy-password-for-tests";
const HOST: &str = "api.example.invalid";
const ORIGIN: &str = "https://api.example.invalid/api";
const ME: &str = "https://api.example.invalid/api/v1/me";
const EVENTS: &[u8] =
    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
const LIMIT: Duration = Duration::from_secs(5);

async fn proxy(destination: &TlsDestination, answer: Answer) -> (SocketAddr, Requests) {
    let requests = Requests::default();
    let address = socks5_proxy(destination.address, answer, requests.clone()).await;
    (address, requests)
}

fn pinned(destination: &TlsDestination) -> PrivateCa {
    PrivateCa::new(&destination.ca_pem, &destination.ca_fingerprint).unwrap()
}

fn socks(address: SocketAddr, password: &str) -> Socks5 {
    Socks5::new(address, USERNAME, password).unwrap()
}

/// The blocking agent as the native client assembles it on a SOCKS5 route,
/// without its sign-in step, which sends nothing without the process-wide
/// account.
fn agent(proxy: &Socks5, ca: Option<&PrivateCa>) -> ureq::Agent {
    agent_within(proxy, ca, LIMIT)
}

fn agent_within(proxy: &Socks5, ca: Option<&PrivateCa>, budget: Duration) -> ureq::Agent {
    let builder = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(budget));
    let route = Route::Socks5 {
        proxy: proxy.clone(),
        ca: ca.cloned(),
    };
    crate::native::routed(super::gated(builder, proxy), &route, false).unwrap()
}

async fn blocking_get(agent: ureq::Agent, url: String) -> Result<u16, ureq::Error> {
    tokio::task::spawn_blocking(move || agent.get(url).call().map(|r| r.status().as_u16()))
        .await
        .unwrap()
}

#[tokio::test]
async fn direct_verified_route_trusts_only_its_root_and_matching_host() {
    let destination = tls_destination("127.0.0.1", Some(EVENTS)).await;
    let base = format!("https://{}", destination.address);
    let wrong = tls_destination("other.example.invalid", Some(EVENTS)).await;
    let wrong_host = format!("https://{}", wrong.address);
    let other = tls_destination("127.0.0.1", Some(EVENTS)).await;
    let request = |ca, origin: String| async move {
        let route = Route::DirectVerified { ca };
        let builder = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(LIMIT));
        let agent = crate::native::routed(builder, &route, false).unwrap();
        blocking_get(agent, format!("{origin}/api/v1/me")).await
    };
    assert_eq!(
        request(Some(pinned(&destination)), base.clone())
            .await
            .unwrap(),
        200
    );
    assert!(request(Some(pinned(&other)), base.clone()).await.is_err());
    assert!(request(None, base).await.is_err());
    let error = request(Some(pinned(&wrong)), wrong_host).await.unwrap_err();
    assert!(
        matches!(error, ureq::Error::Io(ref io) if io.kind() == std::io::ErrorKind::InvalidData),
        "{error:?}"
    );
    let origin = format!("https://{}/api", destination.address);
    let good = client(
        &origin,
        Route::DirectVerified {
            ca: Some(pinned(&destination)),
        },
    );
    assert!(stream(&good).await.is_ok());
    let bad = client(
        &origin,
        Route::DirectVerified {
            ca: Some(pinned(&other)),
        },
    );
    assert_eq!(stream(&bad).await, Err(LiveError::Network));
}

#[tokio::test]
async fn presented_fingerprint_root_is_checked_on_direct_and_socks_routes() {
    let destination = tls_destination_with_root("127.0.0.1", Some(EVENTS)).await;
    let absent = tls_destination("127.0.0.1", Some(EVENTS)).await;
    let other = tls_destination_with_root("127.0.0.1", Some(EVENTS)).await;
    let ca = PrivateCa::from_fingerprint(&destination.ca_fingerprint).unwrap();
    let direct = || Route::DirectVerified {
        ca: Some(ca.clone()),
    };
    let request = |server: &TlsDestination, route: Route| {
        let address = server.address;
        async move {
            let builder = ureq::Agent::config_builder().timeout_global(Some(LIMIT));
            let agent = crate::native::routed(builder, &route, false).unwrap();
            blocking_get(agent, format!("https://{address}/api/v1/me")).await
        }
    };
    assert_eq!(request(&destination, direct()).await.unwrap(), 200);
    let error = request(&absent, direct()).await.unwrap_err();
    assert_eq!(
        super::blocking_failure(&error),
        crate::Error::MissingRoot,
        "{error:?}"
    );
    let error = request(&other, direct()).await.unwrap_err();
    assert_eq!(super::blocking_failure(&error), crate::Error::RootMismatch);
    let wrong_host = tls_destination_with_root("other.example.invalid", Some(EVENTS)).await;
    let wrong_route = Route::DirectVerified {
        ca: Some(PrivateCa::from_fingerprint(&wrong_host.ca_fingerprint).unwrap()),
    };
    let error = request(&wrong_host, wrong_route).await.unwrap_err();
    assert!(
        matches!(error, ureq::Error::Io(ref io) if io.kind() == std::io::ErrorKind::InvalidData)
    );
    let (address, _) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let route = Route::Socks5 {
        proxy: socks(address, PASSWORD),
        ca: Some(ca),
    };
    assert_eq!(request(&destination, route).await.unwrap(), 200);
}

/// A native client on `route`, signed in to nothing, so the stream goes
/// out without a bearer.
fn client(origin: &str, route: Route) -> crate::Client {
    let base = url::Url::parse(&format!("{origin}/")).unwrap();
    crate::Client {
        agent: crate::native::agent(None, &route).unwrap(),
        features: Default::default(),
        base,
        access_jwt: None,
        device_account: None,
        live: true,
        native_lease: None,
        backend: crate::Backend::Subspace,
        org: None,
        route,
    }
}

async fn stream(client: &crate::Client) -> Result<(), LiveError> {
    let http = live::http_client(client)?;
    let projects = BTreeSet::from(["SUB".to_owned()]);
    timeout(LIMIT, live::connect(&http, client, &projects, false, None))
        .await
        .unwrap()
        .map(drop)
}

/// A GET on the blocking agent and the update stream, each on its own
/// connection through the proxy at `address` and trusting `ca` alone.
async fn both_transports(
    origin: &str,
    address: SocketAddr,
    ca: PrivateCa,
) -> Result<(), (Result<u16, ureq::Error>, Result<(), LiveError>)> {
    let proxy = socks(address, PASSWORD);
    let blocking = blocking_get(agent(&proxy, Some(&ca)), format!("{origin}/v1/me")).await;
    let route = Route::Socks5 {
        proxy,
        ca: Some(ca),
    };
    let streaming = stream(&client(origin, route)).await;
    match (blocking, streaming) {
        (Ok(200), Ok(())) => Ok(()),
        failed => Err(failed),
    }
}

#[tokio::test]
async fn both_transports_reach_a_private_ca_server_by_host_name() {
    let destination = tls_destination(HOST, Some(EVENTS)).await;
    let (address, requests) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    both_transports(ORIGIN, address, pinned(&destination))
        .await
        .unwrap();
    assert_eq!(destination.handshakes.load(Ordering::SeqCst), 2);
    assert_eq!(
        *requests.lock().unwrap(),
        vec![(ATYP_DOMAIN, HOST.to_owned(), 443); 2]
    );
}

#[tokio::test]
async fn an_ipv6_server_is_sent_as_an_address_and_verified_as_one() {
    let destination = tls_destination("::1", Some(EVENTS)).await;
    let (address, requests) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    both_transports("https://[::1]:8443/api", address, pinned(&destination))
        .await
        .unwrap();
    assert_eq!(
        *requests.lock().unwrap(),
        vec![(ATYP_IPV6, "::1".to_owned(), 8443); 2]
    );
}

#[tokio::test]
async fn a_certificate_for_another_host_is_refused_on_both_transports() {
    let destination = tls_destination("other.example.invalid", Some(EVENTS)).await;
    let (address, _) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let (blocking, streaming) = both_transports(ORIGIN, address, pinned(&destination))
        .await
        .unwrap_err();
    assert!(blocking.is_err(), "{blocking:?}");
    assert_eq!(streaming, Err(LiveError::Network));
}

#[tokio::test]
async fn refused_or_skipped_credentials_never_reach_the_server() {
    let destination = tls_destination(HOST, Some(EVENTS)).await;
    let (strict, strict_requests) =
        proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let (lax, lax_requests) = proxy(&destination, Answer::NoAuthentication).await;
    for password in ["wrong-proxy-password", PASSWORD] {
        let address = if password == PASSWORD { lax } else { strict };
        let error = blocking_get(agent(&socks(address, password), None), ME.to_owned())
            .await
            .unwrap_err();
        assert_eq!(super::blocking_failure(&error), crate::Error::ProxyRefused);
        let route = Route::Socks5 {
            proxy: socks(address, password),
            ca: None,
        };
        assert_eq!(
            stream(&client(ORIGIN, route)).await,
            Err(LiveError::ProxyRefused),
            "the stream stops"
        );
    }
    assert!(strict_requests.lock().unwrap().is_empty());
    assert!(lax_requests.lock().unwrap().is_empty());
    assert_eq!(destination.handshakes.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn the_transport_objects_never_print_the_credentials() {
    let route = Route::Socks5 {
        proxy: socks("127.0.0.1:1080".parse().unwrap(), PASSWORD),
        ca: None,
    };
    let Route::Socks5 { proxy, .. } = &route else {
        unreachable!()
    };
    let client = client(ORIGIN, route.clone());
    for text in [
        format!("{:?}", agent(proxy, None)),
        format!("{:?}", client.agent),
        format!("{route:?}"),
    ] {
        assert!(
            !text.contains(USERNAME) && !text.contains(PASSWORD),
            "{text}"
        );
    }
    assert!(matches!(
        live::http_client(&client),
        Ok(live::Http::Socks5(_))
    ));
}

#[test]
fn a_socks5_route_carries_only_the_subspace_api_over_https() {
    let socks5 = Route::Socks5 {
        proxy: socks("127.0.0.1:1080".parse().unwrap(), PASSWORD),
        ca: None,
    };
    let https = url::Url::parse(ORIGIN).unwrap();
    let http = url::Url::parse("http://127.0.0.1:8080/api").unwrap();
    let check = |route: &Route, backend, origin| crate::native::check_route(route, backend, origin);
    assert!(check(&socks5, crate::Backend::Subspace, Some(&https)).is_ok());
    assert!(check(&socks5, crate::Backend::Subspace, Some(&http)).is_err());
    assert!(check(&socks5, crate::Backend::Subspace, None).is_err());
    assert!(check(&socks5, crate::Backend::Nett, Some(&https)).is_err());
    assert!(check(&Route::Direct, crate::Backend::Nett, Some(&http)).is_ok());
    let direct = Route::DirectVerified { ca: None };
    assert!(check(&direct, crate::Backend::Subspace, Some(&https)).is_ok());
    assert!(check(&direct, crate::Backend::Subspace, Some(&http)).is_err());
    assert!(check(&direct, crate::Backend::Subspace, None).is_err());
    assert!(check(&direct, crate::Backend::Nett, Some(&https)).is_err());
}

#[tokio::test]
async fn without_a_pinned_ca_a_private_certificate_is_not_trusted() {
    let destination = tls_destination(HOST, Some(EVENTS)).await;
    let (address, requests) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let blocking = blocking_get(agent(&socks(address, PASSWORD), None), ME.to_owned()).await;
    assert!(blocking.is_err(), "{blocking:?}");
    let route = Route::Socks5 {
        proxy: socks(address, PASSWORD),
        ca: None,
    };
    assert_eq!(
        stream(&client(ORIGIN, route)).await,
        Err(LiveError::Network)
    );
    assert_eq!(requests.lock().unwrap().len(), 2, "it was the certificate");
}

#[test]
fn native_bearer_refusal_stays_a_network_failure() {
    let error = ureq::Error::Other(crate::Error::InvalidRequest.into());
    assert_eq!(super::blocking_failure(&error), crate::Error::Network);
}
