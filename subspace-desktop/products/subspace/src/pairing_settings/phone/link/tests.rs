use super::super::{Failure, LIFETIME, RootProblem};
use super::{deadline, issued, pairing_root};
use serde_json::json;
use std::time::{Duration, Instant};
use subspace_api_client::{pairing::Invite, pairing_link::PairingLink};
use subspace_framework::core::Secret;
use url::Url;
use uuid::Uuid;

const INVITE: Uuid = Uuid::from_u128(7);
const COORDINATOR: &str = "https://headscale.example.test";
/// `openssl x509 -in clients/subspace-api/tests/<file>.pem -outform der | shasum -a 256`
const ROOT_FINGERPRINT: &str = "e3d653cf6abb59cf6052d3fe13775597ad4dae368b868ebb36e35754936bbbef";
const ROOT: &str = include_str!("../../../../../../clients/subspace-api/tests/private-root.pem");
const OTHER: &str = include_str!("../../../../../../clients/subspace-api/tests/private-other.pem");

fn invite(network: Option<&str>) -> Invite {
    let mut body = json!({
        "inviteId": INVITE,
        "invite": format!("spair1.{}", "A".repeat(64)),
        "expiresAt": "2090-01-15T08:05:00Z",
    });
    if let Some(coordinator) = network {
        body["network"] = json!({"coordinator": coordinator, "key": "fixture-headscale-key"});
    }
    serde_json::from_value(body).unwrap()
}

fn soon() -> Instant {
    Instant::now() + LIFETIME
}

fn api() -> Url {
    Url::parse("https://api.example.test").unwrap()
}

#[test]
fn a_managed_invite_links_the_coordinator_key_and_private_root() {
    let deadline = Instant::now() + LIFETIME;
    let issued = issued(
        &invite(Some(COORDINATOR)),
        deadline,
        &api(),
        Some(COORDINATOR),
        Some(ROOT_FINGERPRINT),
    );
    assert_eq!(issued.invite.map(|(id, _)| id), Some(INVITE));
    let shown = issued.shown.ok().unwrap();
    assert!(!shown.sign_in_only);
    assert_eq!(shown.deadline, deadline);
    let link = PairingLink::parse(shown.link.expose()).unwrap();
    assert_eq!(link.api().as_str(), "https://api.example.test/");
    assert_eq!(link.invite().expose(), format!("spair1.{}", "A".repeat(64)));
    assert_eq!(
        link.expires_at(),
        3_788_150_700,
        "the link keeps the absolute expiry"
    );
    assert_eq!(
        link.control().map(Url::as_str),
        Some("https://headscale.example.test/")
    );
    assert_eq!(
        link.key().map(Secret::expose),
        Some("fixture-headscale-key")
    );
    assert_eq!(link.ca_fingerprint(), Some(ROOT_FINGERPRINT));
    assert!(!format!("{:?}", shown.link).contains("spair1"));
}

#[test]
fn a_sign_in_invite_never_carries_a_headscale_key() {
    let issued = issued(&invite(Some(COORDINATOR)), soon(), &api(), None, None);
    let shown = issued.shown.ok().unwrap();
    assert!(shown.sign_in_only);
    let link = PairingLink::parse(shown.link.expose()).unwrap();
    assert!(link.control().is_none());
    assert!(link.key().is_none());
    assert!(link.ca_fingerprint().is_none());
}

#[test]
fn a_managed_invite_without_its_own_grant_is_refused_but_kept_for_cancelling() {
    for network in [None, Some("https://other.example.test")] {
        let issued = issued(&invite(network), soon(), &api(), Some(COORDINATOR), None);
        assert_eq!(issued.invite.map(|(id, _)| id), Some(INVITE));
        assert_eq!(issued.shown.err(), Some(Failure::MissingKey));
    }
    let plain = Url::parse("http://127.0.0.1:3000").unwrap();
    let issued = issued(&invite(None), soon(), &plain, None, None);
    assert_eq!(issued.shown.err(), Some(Failure::InvalidLink));
}

#[test]
fn one_private_root_pins_both_the_api_and_irc() {
    assert_eq!(pairing_root(None, None), Ok(None));
    assert_eq!(
        pairing_root(Some(ROOT), None),
        Ok(Some(ROOT_FINGERPRINT.into()))
    );
    assert_eq!(
        pairing_root(Some(ROOT), Some(ROOT)),
        Ok(Some(ROOT_FINGERPRINT.into()))
    );
    assert_eq!(
        pairing_root(Some(ROOT), Some(OTHER)),
        Err(Failure::PrivateRoot(RootProblem::Differ))
    );
    assert_eq!(
        pairing_root(None, Some(ROOT)),
        Err(Failure::PrivateRoot(RootProblem::IrcOnly))
    );
    assert_eq!(
        pairing_root(Some("not a certificate"), None),
        Err(Failure::PrivateRoot(RootProblem::Unreadable))
    );
    assert_eq!(
        pairing_root(Some(ROOT), Some("not a certificate")),
        Err(Failure::PrivateRoot(RootProblem::Unreadable))
    );
}

#[test]
fn the_countdown_follows_the_api_clock_but_never_exceeds_five_minutes() {
    let received = Instant::now();
    let left = Duration::from_secs(120);
    assert_eq!(deadline(received, left), received + left);
    assert_eq!(
        deadline(received, Duration::from_secs(86_400)),
        received + LIFETIME
    );
    assert_eq!(deadline(received, Duration::ZERO), received);
}
