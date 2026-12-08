use super::{Failure, PhonePairing, Shown, State, Status, countdown, shown};
use serde_json::{Value, json};
use subspace_api_client::{
    pairing::{Invite, InviteRecord},
    pairing_link::PairingLink,
};
use subspace_framework::core::Secret;
use url::Url;
use uuid::Uuid;

const NOW: u64 = 1_800_000_000;
const INVITE: Uuid = Uuid::from_u128(7);
const CA: &str = "e3d653cf6abb59cf6052d3fe13775597ad4dae368b868ebb36e35754936bbbef";

fn issued(id: Uuid) -> Shown {
    Shown {
        id,
        link: Secret::new("subspace://pair#v=1"),
        expires_at: NOW + 300,
        sign_in_only: false,
    }
}

fn showing() -> (PhonePairing, u64) {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open().unwrap();
    assert!(pairing.created(attempt, Ok(issued(INVITE))).is_none());
    (pairing, attempt)
}

fn invite(network: bool) -> Invite {
    let mut body = json!({
        "inviteId": INVITE,
        "invite": format!("spair1.{}", "A".repeat(64)),
        "expiresAt": "2027-01-15T08:05:00Z",
    });
    if network {
        body["network"] = json!({
            "coordinator": "https://headscale.example.test",
            "key": "fixture-headscale-key",
        });
    }
    serde_json::from_value(body).unwrap()
}

fn record(body: Value) -> InviteRecord {
    serde_json::from_value(body).unwrap()
}

#[test]
fn opening_creates_one_invite_at_a_time() {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open().unwrap();
    assert!(matches!(pairing.state(), State::Creating));
    assert!(pairing.is_live(attempt));
    assert!(pairing.open().is_none());
    pairing.created(attempt, Ok(issued(INVITE)));
    assert!(pairing.open().is_none());
    assert_eq!(pairing.shown_invite(attempt), Some(INVITE));
}

#[test]
fn a_shown_invite_counts_down_expires_and_renews() {
    let (mut pairing, attempt) = showing();
    assert_eq!(pairing.remaining_seconds(NOW + 1), Some(299));
    pairing.tick(NOW + 299);
    assert!(pairing.link().is_some());
    pairing.tick(NOW + 300);
    assert!(matches!(pairing.state(), State::Expired));
    assert!(pairing.link().is_none());
    assert!(!pairing.is_live(attempt));
    let renewal = pairing.open().unwrap();
    assert_ne!(renewal, attempt);
    assert!(matches!(pairing.state(), State::Creating));
}

#[test]
fn closing_cancels_only_an_unused_shown_invite() {
    let (mut pairing, attempt) = showing();
    assert_eq!(pairing.close(), Some(INVITE));
    assert!(matches!(pairing.state(), State::Closed));
    assert!(!pairing.is_live(attempt));
    assert!(pairing.close().is_none());

    let (mut expired, _) = showing();
    expired.tick(NOW + 300);
    assert!(expired.close().is_none());

    let (mut paired, _) = showing();
    paired.status(
        INVITE,
        Status::Redeemed {
            label: Some("Fixture phone".into()),
        },
    );
    assert!(paired.close().is_none());
}

#[test]
fn an_invite_that_arrives_after_closing_is_returned_for_cancelling() {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open().unwrap();
    pairing.close();
    assert_eq!(pairing.created(attempt, Ok(issued(INVITE))), Some(INVITE));
    assert!(matches!(pairing.state(), State::Closed));

    let stale = pairing.open().unwrap();
    pairing.close();
    let current = pairing.open().unwrap();
    let late = Uuid::from_u128(8);
    assert_eq!(pairing.created(stale, Ok(issued(late))), Some(late));
    assert!(matches!(pairing.state(), State::Creating));
    assert!(pairing.created(current, Ok(issued(INVITE))).is_none());
    assert_eq!(pairing.shown_invite(current), Some(INVITE));
}

#[test]
fn a_failed_invite_can_be_retried() {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open().unwrap();
    assert!(
        pairing
            .created(attempt, Err(Failure::PrivateRoot))
            .is_none()
    );
    assert!(matches!(
        pairing.state(),
        State::Failed(Failure::PrivateRoot)
    ));
    assert!(pairing.open().is_some());
}

#[test]
fn status_pairs_with_the_device_label_or_fails_when_gone() {
    let (mut pairing, attempt) = showing();
    pairing.status(INVITE, Status::Pending);
    assert_eq!(pairing.shown_invite(attempt), Some(INVITE));
    pairing.status(Uuid::from_u128(9), Status::Gone);
    assert_eq!(pairing.shown_invite(attempt), Some(INVITE));
    pairing.status(
        INVITE,
        Status::Redeemed {
            label: Some("Fixture phone".into()),
        },
    );
    assert!(matches!(
        pairing.state(),
        State::Paired { label: Some(label) } if label == "Fixture phone"
    ));

    let (mut gone, _) = showing();
    gone.status(INVITE, Status::Gone);
    assert!(matches!(gone.state(), State::Failed(Failure::Gone)));
}

#[test]
fn status_reads_the_invite_record() {
    let device = json!({"id": Uuid::from_u128(2), "label": "Fixture phone"});
    let at = "2027-01-15T08:01:00Z";
    let cases = [
        (
            json!({"redeemedAt": at, "revokedAt": null, "redeemedDevice": device}),
            Status::Redeemed {
                label: Some("Fixture phone".into()),
            },
        ),
        (
            json!({"redeemedAt": at, "revokedAt": null}),
            Status::Redeemed { label: None },
        ),
        (
            json!({"redeemedAt": null, "revokedAt": at, "redeemedDevice": null}),
            Status::Gone,
        ),
        (
            json!({"redeemedAt": null, "revokedAt": null, "redeemedDevice": null}),
            Status::Pending,
        ),
    ];
    for (body, expected) in cases {
        assert_eq!(Status::from_record(record(body)), expected);
    }
}

#[test]
fn a_managed_invite_links_the_coordinator_key_and_private_root() {
    let api = Url::parse("https://api.example.test").unwrap();
    let shown = shown(&invite(true), &api, true, Some(CA)).unwrap();
    assert_eq!(shown.id, INVITE);
    assert!(!shown.sign_in_only);
    let link = PairingLink::parse(shown.link.expose()).unwrap();
    assert_eq!(link.api().as_str(), "https://api.example.test/");
    assert_eq!(link.invite().expose(), format!("spair1.{}", "A".repeat(64)));
    assert_eq!(link.expires_at(), shown.expires_at);
    assert_eq!(
        link.control().map(Url::as_str),
        Some("https://headscale.example.test/")
    );
    assert_eq!(
        link.key().map(Secret::expose),
        Some("fixture-headscale-key")
    );
    assert_eq!(link.ca_fingerprint(), Some(CA));
    assert!(!format!("{:?}", shown.link).contains("spair1"));
}

#[test]
fn a_sign_in_invite_never_carries_a_headscale_key() {
    let api = Url::parse("https://api.example.test").unwrap();
    let shown = shown(&invite(true), &api, false, None).unwrap();
    assert!(shown.sign_in_only);
    let link = PairingLink::parse(shown.link.expose()).unwrap();
    assert!(link.control().is_none());
    assert!(link.key().is_none());
    assert!(link.ca_fingerprint().is_none());
}

#[test]
fn a_managed_invite_without_its_grant_or_a_link_fails() {
    let api = Url::parse("https://api.example.test").unwrap();
    assert_eq!(
        shown(&invite(false), &api, true, None).err(),
        Some(Failure::Issue)
    );
    let plain = Url::parse("http://127.0.0.1:3000").unwrap();
    assert_eq!(
        shown(&invite(false), &plain, false, None).err(),
        Some(Failure::Issue)
    );
}

#[test]
fn the_countdown_shows_minutes_and_seconds() {
    assert_eq!(countdown(300), "Expires in 5:00");
    assert_eq!(countdown(61), "Expires in 1:01");
    assert_eq!(countdown(9), "Expires in 0:09");
}
