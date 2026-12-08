use super::{Socks5, Socks5Error};
use std::io::{self, Read, Write};
use subspace_proxy_fixture::{ATYP_DOMAIN, Answer, Requests, socks5_proxy, tls_destination};

const USERNAME: &str = "tsnet";
const PASSWORD: &str = "proxy-password-for-tests";

/// A proxy that answers with `script` and records what the client sent.
struct Scripted {
    script: io::Cursor<Vec<u8>>,
    sent: Vec<u8>,
}

impl Scripted {
    fn new(script: &[&[u8]]) -> Self {
        Self {
            script: io::Cursor::new(script.concat()),
            sent: Vec::new(),
        }
    }
}

impl Read for Scripted {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.script.read(buf)
    }
}

impl Write for Scripted {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.sent.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn proxy() -> Socks5 {
    Socks5::new("127.0.0.1:1080".parse().unwrap(), USERNAME, PASSWORD).unwrap()
}

const CHOSE_PASSWORD: &[u8] = &[5, 2];
const ACCEPTED: &[u8] = &[1, 0];
const CONNECTED_V4: &[u8] = &[5, 0, 0, 1, 127, 0, 0, 1, 0x1f, 0x90];

fn handshake(script: &[&[u8]], host: &str, port: u16) -> (Result<(), Socks5Error>, Vec<u8>) {
    let mut stream = Scripted::new(script);
    let result = proxy().handshake(&mut stream, host, port);
    (result, stream.sent)
}

fn credentials() -> Vec<u8> {
    [&[1, 5][..], USERNAME.as_bytes(), &[24], PASSWORD.as_bytes()].concat()
}

#[test]
fn offers_only_a_username_and_password_and_sends_a_host_name_for_the_proxy() {
    let (result, sent) = handshake(
        &[CHOSE_PASSWORD, ACCEPTED, CONNECTED_V4],
        "irc.example.invalid",
        6697,
    );
    result.unwrap();
    let expected = [
        &[5, 1, 2][..],
        &credentials(),
        &[5, 1, 0, 3, 19],
        b"irc.example.invalid",
        &[0x1a, 0x29],
    ]
    .concat();
    assert_eq!(sent, expected);
}

#[test]
fn sends_ip_addresses_as_addresses_with_or_without_brackets() {
    for (host, encoded) in [
        ("192.0.2.7", [&[1][..], &[192, 0, 2, 7]].concat()),
        (
            "[2001:db8::1]",
            [
                &[4][..],
                &"2001:db8::1"
                    .parse::<std::net::Ipv6Addr>()
                    .unwrap()
                    .octets(),
            ]
            .concat(),
        ),
        (
            "2001:db8::1",
            [
                &[4][..],
                &"2001:db8::1"
                    .parse::<std::net::Ipv6Addr>()
                    .unwrap()
                    .octets(),
            ]
            .concat(),
        ),
    ] {
        let (result, sent) = handshake(&[CHOSE_PASSWORD, ACCEPTED, CONNECTED_V4], host, 443);
        result.unwrap();
        let request = &sent[3 + credentials().len()..];
        assert_eq!(
            request,
            [&[5, 1, 0][..], &encoded, &[1, 187]].concat(),
            "{host}"
        );
    }
}

#[test]
fn reads_every_bound_address_form() {
    let v6 = [&[5, 0, 0, 4][..], &[0; 18]].concat();
    let domain = [&[5, 0, 0, 3, 4][..], b"name", &[0, 80]].concat();
    for reply in [CONNECTED_V4, &v6, &domain] {
        let mut stream = Scripted::new(&[CHOSE_PASSWORD, ACCEPTED, reply, b"after"]);
        proxy()
            .handshake(&mut stream, "api.example.invalid", 443)
            .unwrap();
        let mut rest = String::new();
        stream.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "after", "the reply is read exactly");
    }
}

#[test]
fn a_proxy_that_skips_authentication_never_gets_the_credentials() {
    let (result, sent) = handshake(&[&[5, 0], CONNECTED_V4], "api.example.invalid", 443);
    assert!(matches!(result, Err(Socks5Error::Protocol)), "{result:?}");
    assert_eq!(sent, [5, 1, 2], "nothing after the greeting");
}

#[test]
fn refused_credentials_are_an_authentication_failure_that_is_not_retried() {
    for script in [&[&[5, 0xff][..]][..], &[CHOSE_PASSWORD, &[1, 1]]] {
        let (result, sent) = handshake(script, "api.example.invalid", 443);
        let error = result.unwrap_err();
        assert!(matches!(error, Socks5Error::Authentication), "{error:?}");
        assert!(!error.retryable());
        assert!(!sent.windows(3).any(|w| w == [5, 1, 0]), "no CONNECT sent");
    }
}

#[test]
fn a_proxy_that_cannot_reach_the_server_reports_its_reply() {
    let (result, _) = handshake(
        &[CHOSE_PASSWORD, ACCEPTED, &[5, 4, 0, 1, 0, 0, 0, 0, 0, 0]],
        "api.example.invalid",
        443,
    );
    let error = result.unwrap_err();
    assert!(matches!(error, Socks5Error::Destination(4)), "{error:?}");
    assert!(error.retryable());
    assert!(error.to_string().contains("reply 4"), "{error}");
}

#[test]
fn a_closed_or_malformed_proxy_fails_without_hanging() {
    let (result, _) = handshake(&[&[5]], "api.example.invalid", 443);
    assert!(matches!(result, Err(Socks5Error::Unreachable(_))));
    let (result, _) = handshake(&[&[4, 2]], "api.example.invalid", 443);
    assert!(matches!(result, Err(Socks5Error::Protocol)));
    let (result, _) = handshake(
        &[CHOSE_PASSWORD, ACCEPTED, &[5, 0, 0, 9]],
        "api.example.invalid",
        443,
    );
    assert!(matches!(result, Err(Socks5Error::Protocol)));
}

#[test]
fn unsendable_destinations_are_refused_before_anything_is_sent() {
    for (host, port) in [
        ("", 443),
        ("api.example.invalid", 0),
        ("[api.example.invalid]", 443),
        (&*"a".repeat(256), 443),
    ] {
        let (result, sent) = handshake(&[], host, port);
        assert!(
            matches!(result, Err(Socks5Error::InvalidDestination)),
            "{host}"
        );
        assert!(sent.is_empty());
    }
}

#[test]
fn only_a_loopback_proxy_with_bounded_credentials_is_accepted() {
    let address = "127.0.0.1:1080".parse().unwrap();
    assert!(Socks5::new("192.0.2.42:1080".parse().unwrap(), USERNAME, PASSWORD).is_err());
    assert!(Socks5::new("127.0.0.1:0".parse().unwrap(), USERNAME, PASSWORD).is_err());
    assert!(Socks5::new(address, "", PASSWORD).is_err());
    assert!(Socks5::new(address, USERNAME, &"p".repeat(256)).is_err());
    assert!(Socks5::new("[::1]:1080".parse().unwrap(), &"u".repeat(255), PASSWORD).is_ok());
}

#[test]
fn credentials_never_print() {
    let debug = format!("{:?}", proxy());
    assert!(
        !debug.contains(USERNAME) && !debug.contains(PASSWORD),
        "{debug}"
    );
    let (result, _) = handshake(&[CHOSE_PASSWORD, &[1, 1]], "api.example.invalid", 443);
    let error = result.unwrap_err();
    for text in [error.to_string(), format!("{error:?}")] {
        assert!(
            !text.contains(USERNAME) && !text.contains(PASSWORD),
            "{text}"
        );
    }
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
