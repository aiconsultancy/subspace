//! The Tokio handshake, against scripted and fixture proxies.
use super::{ACCEPTED, CHOSE_PASSWORD, CONNECTED_V4, PASSWORD, USERNAME, proxy};
use crate::{Socks5, Socks5Error};
use subspace_proxy_fixture::{ATYP_DOMAIN, Answer, Requests, socks5_proxy, tls_destination};

/// The Tokio handshake against a proxy that answers with `script`, and what
/// the client sent.
async fn negotiate(script: &[&[u8]]) -> (Result<(), Socks5Error>, Vec<u8>, Vec<u8>) {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let (mut client, mut server) = tokio::io::duplex(4096);
    server.write_all(&script.concat()).await.unwrap();
    server.write_all(b"after").await.unwrap();
    let request = Socks5::request("api.example.invalid", 443).unwrap();
    let result = proxy().negotiate(&mut client, &request).await;
    let mut rest = Vec::new();
    if result.is_ok() {
        let mut after = [0; 5];
        client.read_exact(&mut after).await.unwrap();
        rest = after.to_vec();
    }
    drop(client);
    let mut sent = Vec::new();
    server.read_to_end(&mut sent).await.unwrap();
    (result, sent, rest)
}

#[tokio::test]
async fn the_tokio_handshake_reads_every_bound_address_form_exactly() {
    let v6 = [&[5, 0, 0, 4][..], &[0; 18]].concat();
    let domain = [&[5, 0, 0, 3, 4][..], b"name", &[0, 80]].concat();
    for reply in [CONNECTED_V4, &v6, &domain] {
        let (result, _, rest) = negotiate(&[CHOSE_PASSWORD, ACCEPTED, reply]).await;
        result.unwrap();
        assert_eq!(rest, b"after");
    }
}

#[tokio::test]
async fn the_tokio_handshake_never_gives_credentials_to_a_proxy_that_skips_them() {
    let (result, sent, _) = negotiate(&[&[5, 0], CONNECTED_V4]).await;
    assert!(matches!(result, Err(Socks5Error::Protocol)), "{result:?}");
    assert_eq!(sent, [5, 1, 2]);
    let (result, _, _) = negotiate(&[CHOSE_PASSWORD, &[1, 1]]).await;
    assert!(matches!(result, Err(Socks5Error::Authentication)));
    let (result, _, _) =
        negotiate(&[CHOSE_PASSWORD, ACCEPTED, &[5, 4, 0, 1, 0, 0, 0, 0, 0, 0]]).await;
    assert!(matches!(result, Err(Socks5Error::Destination(4))));
}

#[tokio::test]
async fn connects_through_a_proxy_by_host_name() {
    let destination = tls_destination("irc.example.invalid", None).await;
    let requests = Requests::default();
    let address = socks5_proxy(
        destination.address,
        Answer::Credentials(USERNAME, PASSWORD),
        requests.clone(),
    )
    .await;
    let proxy = Socks5::new(address, USERNAME, PASSWORD).unwrap();
    proxy.connect("irc.example.invalid", 6697).await.unwrap();
    assert_eq!(
        *requests.lock().unwrap(),
        vec![(ATYP_DOMAIN, "irc.example.invalid".to_owned(), 6697)]
    );
    let wrong = Socks5::new(address, USERNAME, "wrong-password").unwrap();
    let error = wrong
        .connect("irc.example.invalid", 6697)
        .await
        .unwrap_err();
    assert!(matches!(error, Socks5Error::Authentication), "{error:?}");
    assert_eq!(requests.lock().unwrap().len(), 1);
}
