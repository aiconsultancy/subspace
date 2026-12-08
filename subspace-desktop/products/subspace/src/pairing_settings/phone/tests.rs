use super::{
    Cancelled, Failure, Finished, Issued, LIFETIME, PhonePairing, Shown, State, Status, countdown,
    retry_delay,
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use subspace_api_client::pairing::InviteRecord;
use subspace_framework::core::Secret;
use uuid::Uuid;

const INVITE: Uuid = Uuid::from_u128(7);
const ACCOUNT: Option<u64> = Some(4);

fn shown(id: Uuid, deadline: Instant) -> Shown {
    Shown {
        id,
        link: Secret::new("subspace://pair#v=1"),
        deadline,
        sign_in_only: false,
    }
}

fn ok(id: Uuid, deadline: Instant) -> Issued {
    Issued {
        invite: Some((id, deadline)),
        shown: Ok(shown(id, deadline)),
    }
}

fn showing(deadline: Instant) -> (PhonePairing, u64) {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open(ACCOUNT).unwrap();
    assert_eq!(
        pairing.finished(attempt, ok(INVITE, deadline)),
        Finished::default()
    );
    (pairing, attempt)
}

fn record(body: Value) -> InviteRecord {
    serde_json::from_value(body).unwrap()
}

#[test]
fn opening_binds_one_attempt_to_its_account() {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open(ACCOUNT).unwrap();
    assert!(pairing.belongs_to(ACCOUNT));
    assert!(pairing.is_live(attempt));
    assert!(pairing.open(Some(9)).is_none(), "one attempt at a time");
    assert!(pairing.belongs_to(ACCOUNT));
    assert!(pairing.close().is_none());
    assert!(!pairing.belongs_to(ACCOUNT));
}

#[test]
fn a_new_request_waits_until_the_previous_one_has_finished() {
    let mut pairing = PhonePairing::default();
    let first = pairing.open(ACCOUNT).unwrap();
    pairing.close();
    assert!(
        pairing.open(ACCOUNT).is_none(),
        "the first request may still commit"
    );
    assert!(matches!(&pairing.state, State::Creating));
    let deadline = Instant::now() + LIFETIME;
    let finished = pairing.finished(first, ok(INVITE, deadline));
    let second = finished.issue.unwrap();
    assert_eq!(finished.cancel, Some((INVITE, deadline)));
    assert_ne!(second, first);
    let next = Uuid::from_u128(8);
    assert_eq!(
        pairing.finished(second, ok(next, deadline)),
        Finished::default()
    );
    assert_eq!(pairing.shown_invite(second), Some(next));
}

#[test]
fn an_invite_for_a_closed_attempt_is_cancelled() {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open(ACCOUNT).unwrap();
    pairing.close();
    let deadline = Instant::now() + LIFETIME;
    let finished = pairing.finished(attempt, ok(INVITE, deadline));
    assert_eq!(finished.cancel, Some((INVITE, deadline)));
    assert!(finished.issue.is_none());
    assert!(matches!(&pairing.state, State::Closed));
}

#[test]
fn an_invite_that_cannot_be_shown_is_cancelled() {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open(ACCOUNT).unwrap();
    let deadline = Instant::now() + LIFETIME;
    let issued = Issued {
        invite: Some((INVITE, deadline)),
        shown: Err(Failure::MissingKey),
    };
    let finished = pairing.finished(attempt, issued);
    assert_eq!(finished.cancel, Some((INVITE, deadline)));
    assert!(matches!(&pairing.state, State::Failed(Failure::MissingKey)));
    assert!(pairing.open(ACCOUNT).is_some(), "a failure can be retried");
}

#[test]
fn closing_cancels_a_shown_or_confirming_invite_only() {
    let deadline = Instant::now() + LIFETIME;
    let (mut pairing, attempt) = showing(deadline);
    assert_eq!(pairing.close(), Some((INVITE, deadline)));
    assert!(!pairing.is_live(attempt));
    assert!(pairing.close().is_none());

    let (mut confirming, _) = showing(Instant::now());
    assert_eq!(confirming.tick(Instant::now()), Some(INVITE));
    assert_eq!(confirming.close().map(|(id, _)| id), Some(INVITE));

    let (mut paired, _) = showing(deadline);
    paired.status(INVITE, Status::Redeemed { label: None });
    assert!(paired.close().is_none());
}

#[test]
fn the_deadline_hides_the_link_and_asks_once_more() {
    let start = Instant::now();
    let deadline = start + LIFETIME;
    let (mut pairing, attempt) = showing(deadline);
    assert_eq!(pairing.remaining_seconds(start), Some(300));
    assert_eq!(
        pairing.remaining_seconds(deadline - Duration::from_millis(1500)),
        Some(2)
    );
    assert!(pairing.tick(deadline - Duration::from_millis(1)).is_none());
    assert_eq!(pairing.tick(deadline), Some(INVITE));
    assert!(
        pairing.link().is_none(),
        "no QR code or copy after the deadline"
    );
    assert!(pairing.shown_invite(attempt).is_none(), "the poll stops");
    assert!(pairing.is_live(attempt));
    assert!(pairing.tick(deadline).is_none());
    pairing.status(INVITE, Status::Pending);
    pairing.status(INVITE, Status::Gone);
    assert!(
        matches!(&pairing.state, State::Confirming(_)),
        "a read from before the deadline does not decide"
    );
    pairing.confirmed(INVITE, Status::Pending);
    assert!(matches!(&pairing.state, State::Expired));
    assert!(
        pairing.open(ACCOUNT).is_some(),
        "an expired invite can be renewed"
    );
}

#[test]
fn a_last_moment_redemption_shows_paired() {
    let (mut pairing, _) = showing(Instant::now());
    pairing.tick(Instant::now());
    pairing.confirmed(
        INVITE,
        Status::Redeemed {
            label: Some("Fixture phone".into()),
        },
    );
    assert!(matches!(
        &pairing.state,
        State::Paired { label: Some(label) } if label == "Fixture phone"
    ));
}

#[test]
fn status_pairs_or_fails_only_for_the_shown_invite() {
    let (mut pairing, attempt) = showing(Instant::now() + LIFETIME);
    pairing.status(INVITE, Status::Pending);
    pairing.status(Uuid::from_u128(9), Status::Gone);
    assert_eq!(pairing.shown_invite(attempt), Some(INVITE));
    pairing.status(INVITE, Status::Gone);
    assert!(matches!(&pairing.state, State::Failed(Failure::Gone)));

    let (mut late, _) = showing(Instant::now());
    late.tick(Instant::now());
    late.status(INVITE, Status::Redeemed { label: None });
    assert!(
        matches!(&late.state, State::Paired { label: None }),
        "a redemption seen by an earlier read still counts"
    );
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
fn cancellation_retries_back_off_to_thirty_seconds() {
    let delays: Vec<_> = (1..=8).map(|tries| retry_delay(tries).as_secs()).collect();
    assert_eq!(delays, [1, 2, 4, 8, 16, 30, 30, 30]);
    assert_ne!(Cancelled::Retry, Cancelled::Settled);
}

#[test]
fn the_countdown_shows_minutes_and_seconds() {
    assert_eq!(countdown(300), "Expires in 5:00");
    assert_eq!(countdown(61), "Expires in 1:01");
    assert_eq!(countdown(9), "Expires in 0:09");
}
