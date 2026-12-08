use super::{
    Cancelled, Failure, Finished, Issued, LIFETIME, Link, Moment, PhonePairing, State, Status,
    countdown, retry_delay,
};
use serde_json::{Value, json};
use std::time::{Duration, Instant, SystemTime};
use subspace_api_client::pairing::InviteRecord;
use subspace_framework::core::Secret;
use uuid::Uuid;

const INVITE: Uuid = Uuid::from_u128(7);
const ACCOUNT: Option<u64> = Some(4);

fn start() -> Moment {
    Moment {
        instant: Instant::now(),
        wall: SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000),
    }
}

fn later(moment: Moment, by: Duration) -> Moment {
    Moment {
        instant: moment.instant + by,
        wall: moment.wall + by,
    }
}

fn ok(id: Uuid, time_left: Duration) -> Issued {
    Issued {
        invite: Some(id),
        time_left,
        link: Ok(Link {
            link: Secret::new("subspace://pair#v=1"),
            sign_in_only: false,
        }),
    }
}

/// An attempt showing `INVITE`, received at `start()` with the full lifetime.
fn showing() -> (PhonePairing, u64, Moment) {
    let received = start();
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open(ACCOUNT).unwrap();
    let finished = pairing.finished(attempt, ok(INVITE, LIFETIME), received);
    assert_eq!(finished, Finished::default());
    (pairing, attempt, received)
}

/// An attempt whose countdown has just ended.
fn confirming() -> (PhonePairing, Moment) {
    let (mut pairing, _, received) = showing();
    let deadline = later(received, LIFETIME);
    assert_eq!(pairing.tick(deadline), Some(INVITE));
    (pairing, deadline)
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
    assert!(pairing.waits(ACCOUNT));
    pairing.close();
    assert!(pairing.waits(ACCOUNT), "a closed request may still commit");
    assert!(pairing.open(ACCOUNT).is_none());
    assert!(matches!(&pairing.state, State::Creating));
    let received = start();
    let finished = pairing.finished(first, ok(INVITE, LIFETIME), received);
    let second = finished.issue.unwrap();
    assert_eq!(finished.cancel, Some(INVITE));
    assert!(pairing.waits(ACCOUNT));
    let next = Uuid::from_u128(8);
    assert_eq!(
        pairing.finished(second, ok(next, LIFETIME), received),
        Finished::default()
    );
    assert!(!pairing.waits(ACCOUNT));
    assert_eq!(pairing.shown_invite(second), Some(next));
}

#[test]
fn an_invite_for_a_closed_attempt_is_cancelled() {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open(ACCOUNT).unwrap();
    pairing.close();
    let finished = pairing.finished(attempt, ok(INVITE, LIFETIME), start());
    assert_eq!(finished.cancel, Some(INVITE));
    assert!(finished.issue.is_none());
    assert!(matches!(&pairing.state, State::Closed));
}

#[test]
fn an_invite_that_cannot_be_shown_is_cancelled() {
    let mut pairing = PhonePairing::default();
    let attempt = pairing.open(ACCOUNT).unwrap();
    let issued = Issued {
        invite: Some(INVITE),
        time_left: LIFETIME,
        link: Err(Failure::MissingKey),
    };
    let finished = pairing.finished(attempt, issued, start());
    assert_eq!(finished.cancel, Some(INVITE));
    assert!(matches!(&pairing.state, State::Failed(Failure::MissingKey)));
    assert!(pairing.open(ACCOUNT).is_some(), "a failure can be retried");
}

#[test]
fn closing_cancels_an_invite_that_may_still_be_unused() {
    let (mut pairing, attempt, _) = showing();
    assert_eq!(pairing.close(), Some(INVITE));
    assert!(!pairing.is_live(attempt));
    assert!(pairing.close().is_none());

    let (mut ending, _) = confirming();
    assert_eq!(ending.close(), Some(INVITE));

    let (mut unconfirmed, _) = confirming();
    unconfirmed.confirmed(INVITE, Status::Unknown);
    assert_eq!(unconfirmed.close(), Some(INVITE));

    // Expired by this device's clock only: the API still calls it pending.
    let (mut expired, _) = confirming();
    expired.confirmed(INVITE, Status::Pending);
    assert!(matches!(&expired.state, State::Expired(Some(INVITE))));
    assert_eq!(expired.close(), Some(INVITE));

    // The API said it is unusable, so there is nothing to cancel.
    let (mut gone, _) = confirming();
    gone.confirmed(INVITE, Status::Gone);
    assert!(gone.close().is_none());

    let (mut paired, _) = confirming();
    paired.confirmed(INVITE, Status::Redeemed { label: None });
    assert!(paired.close().is_none());
}

#[test]
fn a_phone_request_waits_for_another_self_invite_of_its_account() {
    let mut pairing = PhonePairing::default();
    let workstation = pairing.begin_other(ACCOUNT).unwrap();
    assert!(pairing.waits(ACCOUNT));
    assert!(pairing.open(ACCOUNT).is_none(), "the phone request waits");
    assert!(
        pairing.begin_other(ACCOUNT).is_none(),
        "so does a browser invite"
    );
    assert!(
        pairing.begin_other(Some(9)).is_some(),
        "another account does not"
    );
    let attempt = pairing.end_other(workstation).unwrap();
    assert!(pairing.waits(ACCOUNT));
    assert!(
        pairing.begin_other(ACCOUNT).is_none(),
        "the phone request is in flight"
    );
    pairing.finished(attempt, ok(INVITE, LIFETIME), start());
    assert!(pairing.begin_other(ACCOUNT).is_some());
}

#[test]
fn the_deadline_hides_the_link_and_asks_once_more() {
    let (mut pairing, attempt, received) = showing();
    assert_eq!(pairing.remaining_seconds(received), Some(300));
    let almost = later(received, LIFETIME - Duration::from_millis(1500));
    assert_eq!(pairing.remaining_seconds(almost), Some(2));
    assert!(pairing.tick(almost).is_none());
    let deadline = later(received, LIFETIME);
    assert!(
        pairing.link(deadline).is_none(),
        "never copied at the deadline"
    );
    assert_eq!(pairing.tick(deadline), Some(INVITE));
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
    assert!(matches!(&pairing.state, State::Expired(Some(INVITE))));
    assert!(
        pairing.open(ACCOUNT).is_some(),
        "an expired invite can be renewed"
    );
}

#[test]
fn the_wall_clock_ends_a_countdown_that_sleep_stopped() {
    let (mut pairing, _, received) = showing();
    let woken = Moment {
        instant: received.instant + Duration::from_secs(5),
        wall: received.wall + Duration::from_secs(600),
    };
    assert_eq!(pairing.remaining_seconds(woken), Some(0));
    assert!(
        pairing.link(woken).is_none(),
        "an expired link is never copied"
    );
    assert_eq!(pairing.tick(woken), Some(INVITE));
}

#[test]
fn a_failed_last_read_leaves_the_invite_unconfirmed_until_checked_again() {
    let (mut pairing, _) = confirming();
    pairing.confirmed(INVITE, Status::Unknown);
    assert!(matches!(&pairing.state, State::Unconfirmed(INVITE)));
    assert!(pairing.link(start()).is_none(), "the QR code stays hidden");
    assert!(
        pairing.open(ACCOUNT).is_none(),
        "the invite may still be live"
    );
    assert_eq!(pairing.recheck(), Some(INVITE));
    assert!(matches!(&pairing.state, State::Confirming(INVITE)));
    assert!(pairing.recheck().is_none());
    pairing.confirmed(INVITE, Status::Gone);
    assert!(matches!(&pairing.state, State::Expired(None)));
}

#[test]
fn a_redemption_is_final_whenever_it_arrives() {
    let (mut confirmed, _) = confirming();
    confirmed.confirmed(
        INVITE,
        Status::Redeemed {
            label: Some("Fixture phone".into()),
        },
    );
    assert!(matches!(
        &confirmed.state,
        State::Paired { label: Some(label) } if label == "Fixture phone"
    ));
    for last in [Status::Unknown, Status::Pending] {
        let (mut pairing, _) = confirming();
        pairing.confirmed(INVITE, last);
        pairing.status(INVITE, Status::Redeemed { label: None });
        assert!(
            matches!(&pairing.state, State::Paired { label: None }),
            "a poll from before the deadline still pairs"
        );
    }
    let (mut other, _) = confirming();
    other.status(Uuid::from_u128(9), Status::Redeemed { label: None });
    assert!(matches!(&other.state, State::Confirming(INVITE)));
}

#[test]
fn status_fails_a_gone_invite_only_while_it_is_shown() {
    let (mut pairing, attempt, _) = showing();
    pairing.status(INVITE, Status::Pending);
    pairing.status(INVITE, Status::Unknown);
    pairing.status(Uuid::from_u128(9), Status::Gone);
    assert_eq!(pairing.shown_invite(attempt), Some(INVITE));
    pairing.status(INVITE, Status::Gone);
    assert!(matches!(&pairing.state, State::Failed(Failure::Gone)));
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
