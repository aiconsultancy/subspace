use super::server_name;
use rustls::pki_types::ServerName;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use subspace_proxy_fixture::{tls_destination, tls_destination_with_root};

#[tokio::test]
async fn presented_root_is_pinned_and_the_host_is_checked() {
    let destination = tls_destination_with_root("127.0.0.1", None).await;
    let missing = tls_destination("127.0.0.1", None).await;
    let pin = crate::PrivateCa::from_fingerprint(&destination.ca_fingerprint).unwrap();
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let verifier = super::server_verifier(Some(&pin), Vec::new(), provider).unwrap();
    let name = super::server_name("127.0.0.1").unwrap();
    let wrong = super::server_name("localhost").unwrap();
    let now = rustls::pki_types::UnixTime::now();
    assert!(
        verifier
            .verify_server_cert(
                &destination.leaf_der,
                std::slice::from_ref(&destination.ca_der),
                &name,
                &[],
                now
            )
            .is_ok()
    );
    let missing_error = verifier
        .verify_server_cert(&missing.leaf_der, &[], &name, &[], now)
        .unwrap_err();
    assert_eq!(
        super::root_error(&missing_error),
        Some(super::RootError::Missing)
    );
    let mismatch = verifier
        .verify_server_cert(
            &missing.leaf_der,
            std::slice::from_ref(&missing.ca_der),
            &name,
            &[],
            now,
        )
        .unwrap_err();
    assert_eq!(
        super::root_error(&mismatch),
        Some(super::RootError::Mismatch)
    );
    assert!(
        verifier
            .verify_server_cert(
                &destination.leaf_der,
                std::slice::from_ref(&destination.ca_der),
                &wrong,
                &[],
                now
            )
            .is_err()
    );
}

#[tokio::test]
async fn a_genuine_pinned_root_does_not_vouch_for_a_leaf_it_did_not_sign() {
    let pinned = tls_destination_with_root("127.0.0.1", None).await;
    let other = tls_destination("127.0.0.1", None).await;
    let pin = crate::PrivateCa::from_fingerprint(&pinned.ca_fingerprint).unwrap();
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let verifier = super::server_verifier(Some(&pin), Vec::new(), provider).unwrap();
    let name = super::server_name("127.0.0.1").unwrap();
    let error = verifier
        .verify_server_cert(
            &other.leaf_der,
            std::slice::from_ref(&pinned.ca_der),
            &name,
            &[],
            rustls::pki_types::UnixTime::now(),
        )
        .unwrap_err();
    assert_eq!(super::root_error(&error), None);
}

#[tokio::test]
async fn a_pinned_certificate_that_is_not_a_root_is_a_mismatch() {
    let destination = tls_destination_with_root("127.0.0.1", None).await;
    let fingerprint: String = Sha256::digest(&destination.leaf_der)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let pin = crate::PrivateCa::from_fingerprint(&fingerprint).unwrap();
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let verifier = super::server_verifier(Some(&pin), Vec::new(), provider).unwrap();
    let name = super::server_name("127.0.0.1").unwrap();
    let error = verifier
        .verify_server_cert(
            &destination.leaf_der,
            &[],
            &name,
            &[],
            rustls::pki_types::UnixTime::now(),
        )
        .unwrap_err();
    assert_eq!(super::root_error(&error), Some(super::RootError::Mismatch));
}

#[test]
fn one_name_for_the_proxy_request_and_the_certificate_check() {
    let ip = |text: &str| ServerName::from(text.parse::<std::net::IpAddr>().unwrap());
    assert_eq!(server_name("[::1]"), Some(ip("::1")));
    assert_eq!(server_name("::1"), Some(ip("::1")));
    assert_eq!(server_name("192.0.2.7"), Some(ip("192.0.2.7")));
    assert_eq!(
        server_name("irc.example.invalid"),
        Some(ServerName::try_from("irc.example.invalid").unwrap())
    );
    assert_eq!(server_name("[irc.example.invalid]"), None);
    assert_eq!(server_name(""), None);
}
