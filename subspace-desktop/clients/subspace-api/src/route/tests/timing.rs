//! Budgets on a SOCKS5 route: a silent stream, a slow proxy.
use std::time::Duration;

use subspace_proxy_fixture::{Answer, tls_destination_stalling};
use tokio::time::timeout;

use super::{
    HOST, LIMIT, ME, ORIGIN, PASSWORD, USERNAME, agent_within, blocking_get, pinned, proxy, socks,
};
use crate::live::LiveError;

#[tokio::test]
async fn a_stream_that_goes_silent_ends_even_when_reads_are_abandoned() {
    const IDLE: Duration = Duration::from_millis(300);
    const TICK: Duration = Duration::from_millis(50);
    let destination = tls_destination_stalling(
        HOST,
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: ready\ndata: {}\n\n",
    )
    .await;
    let (address, _) = proxy(&destination, Answer::Credentials(USERNAME, PASSWORD)).await;
    let ca = pinned(&destination);
    let stream = crate::route::stream::Stream::new(socks(address, PASSWORD), Some(&ca)).unwrap();
    let url = url::Url::parse(&format!("{ORIGIN}/v1/updates")).unwrap();
    let mut response = stream
        .get(&url, ureq::http::HeaderMap::new(), (LIMIT, IDLE))
        .await
        .unwrap();
    let body = response.body_mut();
    assert!(body.chunk().await.unwrap().is_some(), "ready arrives");
    let ended = timeout(LIMIT, async {
        loop {
            // As the hub does: a tick wins and the read is dropped.
            tokio::select! {
                biased;
                () = tokio::time::sleep(TICK) => {}
                read = body.chunk() => return read,
            }
        }
    })
    .await
    .expect("the idle deadline survives abandoned reads");
    assert_eq!(ended, Err(LiveError::Network));
}

#[tokio::test]
async fn a_slow_proxy_fails_within_the_request_budget() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let silent = socks(listener.local_addr().unwrap(), PASSWORD);
    let started = std::time::Instant::now();
    let error = blocking_get(
        agent_within(&silent, None, Duration::from_millis(300)),
        ME.to_owned(),
    )
    .await
    .unwrap_err();
    assert!(started.elapsed() < Duration::from_secs(2), "{error:?}");
    assert_eq!(
        crate::route::blocking_failure(&error),
        crate::Error::Network
    );
    drop(listener);
}

#[test]
fn the_handshake_gets_only_what_is_left_of_the_budget() {
    use ureq::unversioned::transport::time::{Duration as Budget, Instant as At};
    let started = std::time::Instant::now();
    let timeout = ureq::unversioned::transport::NextTimeout {
        after: Budget::Exact(Duration::from_secs(1)),
        ..Default::default()
    };
    let later = |millis| At::Exact(started + Duration::from_millis(millis));
    let left = crate::route::left(timeout, At::Exact(started), later(300)).unwrap();
    assert_eq!(left.after, Budget::Exact(Duration::from_millis(700)));
    assert!(matches!(
        crate::route::left(timeout, At::Exact(started), later(1000)),
        Err(ureq::Error::Timeout(_))
    ));
}
