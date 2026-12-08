//! A proxy that refuses the route, or will not carry one stream.
use std::{
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use subspace_client_route::Route;
use subspace_proxy_fixture::{Answer, Requests, socks5_proxy, tls_destination_stalling};

use super::{
    HOST, LIMIT, ME, ORIGIN, PASSWORD, USERNAME, agent, blocking_get, client, pinned, proxy, socks,
    stream,
};
use crate::live::LiveError;

/// A proxy that refuses every greeting, counting the connections it gets.
async fn refusing_proxy() -> (SocketAddr, Arc<AtomicUsize>) {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let accepted = Arc::new(AtomicUsize::new(0));
    let counted = accepted.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            counted.fetch_add(1, Ordering::SeqCst);
            let mut greeting = [0; 3];
            if socket.read_exact(&mut greeting).await.is_ok() {
                let _ = socket.write_all(&[5, 0xff]).await;
            }
        }
    });
    (address, accepted)
}

#[tokio::test]
async fn a_refused_route_is_not_tried_again_by_either_transport() {
    let (address, accepted) = refusing_proxy().await;
    let refused = socks(address, PASSWORD);
    let route = Route::Socks5 {
        proxy: refused.clone(),
        ca: None,
    };
    let client = client(ORIGIN, route);
    for _ in 0..2 {
        let read = blocking_get(agent(&refused, None), ME.to_owned())
            .await
            .unwrap_err();
        assert_eq!(
            crate::route::blocking_failure(&read),
            crate::Error::ProxyRefused
        );
        assert_eq!(stream(&client).await, Err(LiveError::ProxyRefused));
    }
    assert_eq!(accepted.load(Ordering::SeqCst), 1, "asked once");
    let replaced = self::client(
        ORIGIN,
        Route::Socks5 {
            proxy: socks(address, PASSWORD),
            ca: None,
        },
    );
    assert_eq!(stream(&replaced).await, Err(LiveError::ProxyRefused));
    assert_eq!(accepted.load(Ordering::SeqCst), 2, "a new route is tried");
}

/// A server that keeps each connection open after one response, so the
/// blocking agent pools it.
const KEPT: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";

#[tokio::test]
async fn a_pooled_tunnel_is_not_used_once_the_route_is_refused() {
    let destination = tls_destination_stalling(HOST, KEPT).await;
    let requests = Requests::default();
    let address = socks5_proxy(
        destination.address,
        Answer::CredentialsOnce(USERNAME, PASSWORD),
        requests.clone(),
    )
    .await;
    let route = socks(address, PASSWORD);
    let ca = pinned(&destination);
    let warm = agent(&route, Some(&ca));
    assert_eq!(
        blocking_get(warm.clone(), ME.to_owned()).await.unwrap(),
        200
    );
    // Another transport on the same route meets the refusal.
    let other = blocking_get(agent(&route, Some(&ca)), ME.to_owned())
        .await
        .unwrap_err();
    assert_eq!(
        crate::route::blocking_failure(&other),
        crate::Error::ProxyRefused
    );
    let started = std::time::Instant::now();
    let pooled = blocking_get(warm, ME.to_owned()).await.unwrap_err();
    assert_eq!(
        crate::route::blocking_failure(&pooled),
        crate::Error::ProxyRefused
    );
    assert!(
        started.elapsed() < LIMIT / 2,
        "failed at once, not on the pooled tunnel"
    );
    assert_eq!(requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn writes_on_a_refused_route_were_not_sent() {
    let (address, _) = refusing_proxy().await;
    let refused = socks(address, PASSWORD);
    let _ = refused.connect(HOST, 443).await;
    let client = client(
        "https://127.0.0.1:9/api",
        Route::Socks5 {
            proxy: refused,
            ca: None,
        },
    );
    let comment = crate::CommentIntent::new("Hello", None).unwrap();
    assert_eq!(
        client.post_comment("SUB-1", &comment).err(),
        Some(crate::WriteError::NotSent)
    );
    let mut changes = crate::issue_writes::IssueChanges::default();
    changes.set(crate::issue_writes::IssueProperty::Title("Renamed".into()));
    assert_eq!(
        client.update_issue("SUB-1", 1, &changes).err(),
        Some(crate::issue_writes::IssueSaveError::NotSent)
    );
}

#[tokio::test]
async fn a_stream_the_proxy_will_not_carry_stops_without_refusing_the_route() {
    let destination = tls_destination_stalling(HOST, KEPT).await;
    let (address, requests) = proxy(&destination, Answer::Replying(USERNAME, PASSWORD, 2)).await;
    let route = socks(address, PASSWORD);
    let client = client(
        ORIGIN,
        Route::Socks5 {
            proxy: route.clone(),
            ca: None,
        },
    );
    assert_eq!(stream(&client).await, Err(LiveError::NotCarried));
    route.check().expect("the route is still usable");
    assert_eq!(stream(&client).await, Err(LiveError::NotCarried));
    assert_eq!(requests.lock().unwrap().len(), 2, "asked again");
}
