use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use subspace_proxy_fixture::{
    tls_destination, tls_destination_stalling_with_root, tls_destination_with_foreign_leaf,
    tls_destination_with_root,
};

use super::{Outcome, PairingClient};
use crate::{
    Error,
    device_token::{self, Algorithm, DeviceSigner},
};

mod capture;

const DATE: &str = "Sat, 10 Oct 2026 10:00:00 GMT";
const PROBE: &[u8] = b"HTTP/1.1 200 OK\r\nDate: Sat, 10 Oct 2026 10:00:00 GMT\r\nConnection: close\r\n\r\n{\"enabled\":true,\"inviteVersion\":\"spair1\",\"redeemPath\":\"/api/v1/pairing/redeem\",\"deviceToken\":{\"type\":\"subspace-device+jwt\",\"issuer\":\"subspace-device\",\"audience\":\"https://api.example.test\",\"algorithms\":[\"EdDSA\",\"ES256\"],\"maxLifetimeSeconds\":300}}";
const CREATED: &[u8] =
    b"HTTP/1.1 201 Created\r\nDate: Sat, 10 Oct 2026 10:00:00 GMT\r\nConnection: close\r\n\r\n{}";
const ME: &[u8] = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"userId\":\"person-1\",\"kind\":\"member\",\"displayName\":\"Ada\"}";
const UNUSABLE: &[u8] = b"HTTP/1.1 401 Unauthorized\r\nDate: Sat, 10 Oct 2026 10:00:00 GMT\r\nContent-Type: application/problem+json\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:pairing-invite-unusable\"}";
const REVOKED: &[u8] = b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/problem+json\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:device-revoked\"}";
const REFUSED: &[u8] = b"HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n{}";
const TIMEOUT: &[u8] = b"HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n";
const RATE: &[u8] = b"HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n";
const SERVER_ERROR: &[u8] = b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n";
const PROXY_UNAUTHORIZED: &[u8] = b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n";
const UNAUTHORIZED: &[u8] = b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n";
const PROXY_FORBIDDEN: &[u8] = b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n";

struct Key(SigningKey);
impl DeviceSigner for Key {
    fn algorithm(&self) -> Algorithm {
        Algorithm::P256
    }
    fn public_key(&self) -> Result<Vec<u8>, Error> {
        Ok(self
            .0
            .verifying_key()
            .to_sec1_point(false)
            .as_bytes()
            .to_vec())
    }
    fn sign(&self, message: &[u8]) -> Result<Vec<u8>, Error> {
        let signature: Signature = self.0.sign(message);
        Ok(signature.to_bytes().to_vec())
    }
}

fn https(address: impl std::fmt::Display) -> String {
    format!("https://{address}")
}

async fn client(reply: &'static [u8]) -> PairingClient {
    let server = tls_destination_with_root("127.0.0.1", Some(reply)).await;
    PairingClient::direct(&https(server.address), Some(&server.ca_fingerprint)).unwrap()
}

async fn confirmation(reply: &'static [u8]) -> super::Answer<crate::model::Me> {
    let client = client(reply).await;
    tokio::task::spawn_blocking(move || {
        let key = Key(SigningKey::from_slice(&[7; 32]).unwrap());
        let certificate = device_token::certificate(&key).unwrap();
        client.confirm(&key, &certificate, "https://api.example.test")
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn probe_redeem_and_confirmation_return_dates_and_typed_results() {
    let probe = client(PROBE).await;
    let answer = tokio::task::spawn_blocking(move || probe.profile())
        .await
        .unwrap();
    assert_eq!(answer.date.as_deref(), Some(DATE));
    assert!(
        matches!(answer.outcome, Outcome::Success(profile) if profile.audience == "https://api.example.test")
    );
    let redeem = client(CREATED).await;
    let answer = tokio::task::spawn_blocking(move || {
        redeem.redeem(
            &subspace_framework::core::Secret::new("spair1.fixture"),
            "certificate",
            "Phone",
        )
    })
    .await
    .unwrap();
    assert_eq!(answer.date.as_deref(), Some(DATE));
    assert!(matches!(answer.outcome, Outcome::Success(())));
    let answer = confirmation(ME).await;
    assert!(answer.date.is_none());
    assert!(matches!(answer.outcome, Outcome::Success(me) if me.display_name == "Ada"));
}

#[tokio::test]
async fn definite_refusals_and_unknown_outcomes_are_distinct() {
    for (reply, status, unusable) in [
        (UNUSABLE, 401, true),
        (REFUSED, 409, false),
        (REVOKED, 401, false),
    ] {
        let client = client(reply).await;
        let answer = tokio::task::spawn_blocking(move || {
            client.redeem(
                &subspace_framework::core::Secret::new("spair1.fixture"),
                "certificate",
                "Phone",
            )
        })
        .await
        .unwrap();
        assert!(
            matches!(answer.outcome, Outcome::Refused { status: actual, invite_unusable } if actual == status && invite_unusable == unusable)
        );
        if unusable {
            assert_eq!(answer.date.as_deref(), Some(DATE));
        }
    }
    for reply in [TIMEOUT, RATE, SERVER_ERROR] {
        let client = client(reply).await;
        let answer = tokio::task::spawn_blocking(move || client.profile())
            .await
            .unwrap();
        assert!(matches!(
            answer.outcome,
            Outcome::Unknown(Error::UnexpectedStatus(408 | 429 | 503))
        ));
    }
}

#[tokio::test]
async fn a_proxy_access_challenge_is_unknown_not_a_refusal() {
    for reply in [PROXY_UNAUTHORIZED, PROXY_FORBIDDEN] {
        let client = client(reply).await;
        let answer = tokio::task::spawn_blocking(move || client.profile())
            .await
            .unwrap();
        assert!(matches!(
            answer.outcome,
            Outcome::Unknown(Error::SignInNeeded)
        ));
    }
}

#[tokio::test]
async fn a_plain_unauthorised_confirmation_is_unknown_not_a_revocation() {
    let answer = confirmation(UNAUTHORIZED).await;
    assert!(matches!(answer.outcome, Outcome::Unknown(_)));
}

#[tokio::test]
async fn revocation_is_recognised_only_by_signed_confirmation() {
    let answer = confirmation(REVOKED).await;
    assert!(matches!(answer.outcome, Outcome::DeviceRevoked));
}

#[tokio::test]
async fn absent_or_wrong_pinned_root_is_reported() {
    let missing = tls_destination("127.0.0.1", Some(PROBE)).await;
    let other = tls_destination_with_root("127.0.0.1", Some(PROBE)).await;
    for (address, fingerprint, expected) in [
        (
            missing.address,
            missing.ca_fingerprint.clone(),
            Error::MissingRoot,
        ),
        (other.address, missing.ca_fingerprint, Error::RootMismatch),
    ] {
        let client = PairingClient::direct(&https(address), Some(&fingerprint)).unwrap();
        let answer = tokio::task::spawn_blocking(move || client.profile())
            .await
            .unwrap();
        assert!(matches!(answer.outcome, Outcome::Unknown(error) if error == expected));
        assert!(answer.date.is_none());
    }
}

#[tokio::test]
async fn a_genuine_pinned_root_does_not_vouch_for_a_leaf_it_did_not_sign() {
    let server = tls_destination_with_foreign_leaf("127.0.0.1", Some(PROBE)).await;
    let client =
        PairingClient::direct(&https(server.address), Some(&server.ca_fingerprint)).unwrap();
    let answer = tokio::task::spawn_blocking(move || client.profile())
        .await
        .unwrap();
    assert!(matches!(answer.outcome, Outcome::Unknown(Error::Network)));
    assert!(answer.date.is_none());
}

#[tokio::test]
async fn system_trust_does_not_accept_the_private_fixture_root() {
    let server = tls_destination_with_root("127.0.0.1", Some(PROBE)).await;
    let client = PairingClient::direct(&https(server.address), None).unwrap();
    let answer = tokio::task::spawn_blocking(move || client.profile())
        .await
        .unwrap();
    assert!(matches!(answer.outcome, Outcome::Unknown(Error::Network)));
    assert!(answer.date.is_none());
}

#[tokio::test]
async fn unreachable_server_is_unknown_without_a_date() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let client = PairingClient::direct(&https(address), None).unwrap();
    let answer = tokio::task::spawn_blocking(move || client.profile())
        .await
        .unwrap();
    assert!(matches!(answer.outcome, Outcome::Unknown(Error::Network)));
    assert!(answer.date.is_none());
}

#[tokio::test]
async fn a_stalled_server_ends_within_the_timeout_as_unknown() {
    let server = tls_destination_stalling_with_root("127.0.0.1", b"HTTP/1.1 200 OK\r\n").await;
    let client = PairingClient::with_timeout(
        &https(server.address),
        Some(&server.ca_fingerprint),
        std::time::Duration::from_secs(1),
    )
    .unwrap();
    let started = std::time::Instant::now();
    let answer = tokio::task::spawn_blocking(move || client.profile())
        .await
        .unwrap();
    assert!(started.elapsed() < std::time::Duration::from_secs(10));
    assert!(matches!(answer.outcome, Outcome::Unknown(_)));
    assert!(answer.date.is_none());
}
