//! The countdown, sleep and the last status read.
use super::super::{PhonePairings, Screen, Showing};
use super::{FIRST, LINK, cancels, close, open, screen, sleep_for, start};
use crate::pairing_settings::phone::{Cancelled, Failure, Status};
use gpui_kit::{Entity, TestAppContext};
use std::time::Duration;

fn seconds(pairings: &Entity<PhonePairings>, cx: &mut TestAppContext) -> Option<u64> {
    match screen(pairings, cx) {
        Some(Screen::Showing(Showing { seconds, .. })) => Some(seconds),
        _ => None,
    }
}

#[gpui_kit::test]
fn the_countdown_runs_its_full_five_minutes_on_the_executor_clock(cx: &mut TestAppContext) {
    let (_, pairings) = start(cx);
    open(&pairings, cx);
    cx.run_until_parked();
    assert_eq!(seconds(&pairings, cx), Some(300));
    for _ in 0..299 {
        cx.executor().advance_clock(Duration::from_secs(1));
        cx.run_until_parked();
    }
    assert_eq!(seconds(&pairings, cx), Some(1));
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Expired)));
}

fn clipboard(cx: &mut TestAppContext) -> Option<String> {
    cx.update(|cx| cx.read_from_clipboard().and_then(|item| item.text()))
}

#[gpui_kit::test]
fn after_sleep_an_expired_link_is_hidden_and_never_copied(cx: &mut TestAppContext) {
    let (_, pairings) = start(cx);
    open(&pairings, cx);
    cx.run_until_parked();
    pairings.update(cx, |pairings, cx| pairings.copy(cx));
    assert_eq!(clipboard(cx).as_deref(), Some(LINK));
    cx.update(|cx| cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string("earlier".into())));

    sleep_for(Duration::from_secs(600));
    assert!(
        matches!(screen(&pairings, cx), Some(Screen::Confirming)),
        "no QR code before the next tick"
    );
    pairings.update(cx, |pairings, cx| pairings.copy(cx));
    assert_eq!(clipboard(cx).as_deref(), Some("earlier"));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Expired)));
}

#[gpui_kit::test]
fn a_failed_last_read_offers_to_check_again(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    *fake.expired.lock().unwrap() = true;
    fake.statuses.lock().unwrap().push_back(Status::Unknown);
    open(&pairings, cx);
    cx.run_until_parked();
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Unconfirmed)));

    fake.statuses.lock().unwrap().push_back(Status::Unknown);
    pairings.update(cx, |pairings, cx| pairings.recheck(cx));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Unconfirmed)));

    fake.statuses
        .lock()
        .unwrap()
        .push_back(Status::Redeemed { label: None });
    pairings.update(cx, |pairings, cx| pairings.recheck(cx));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Paired(None))));
}

#[gpui_kit::test]
fn a_successful_pending_read_at_the_deadline_expires(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    *fake.expired.lock().unwrap() = true;
    fake.statuses.lock().unwrap().push_back(Status::Pending);
    open(&pairings, cx);
    cx.run_until_parked();
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Expired)));
}

#[gpui_kit::test]
fn an_invite_expired_by_this_clock_is_still_cancelled_on_close(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    open(&pairings, cx);
    cx.run_until_parked();
    sleep_for(Duration::from_secs(600));
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Expired)));
    assert!(cancels(&fake).is_empty());
    close(&pairings, cx);
    cx.run_until_parked();
    assert_eq!(
        cancels(&fake),
        [FIRST],
        "only the API can say it is unusable"
    );
}

#[gpui_kit::test]
fn renewing_an_invite_expired_by_this_clock_cancels_it_even_if_the_new_request_fails(
    cx: &mut TestAppContext,
) {
    let (fake, pairings) = start(cx);
    open(&pairings, cx);
    cx.run_until_parked();
    sleep_for(Duration::from_secs(600));
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Expired)));
    *fake.post_fails.lock().unwrap() = true;
    open(&pairings, cx);
    cx.run_until_parked();
    assert!(matches!(
        screen(&pairings, cx),
        Some(Screen::Failed(Failure::Issue))
    ));
    assert_eq!(cancels(&fake), [FIRST], "the old invite is not lost");
    assert!(pairings.read_with(cx, |pairings, _| pairings.gate_is_empty()));
}

fn retrying(fake: &super::Fake) {
    fake.cancel_outcomes
        .lock()
        .unwrap()
        .extend(std::iter::repeat_n(Cancelled::Retry, 1_000));
}

#[gpui_kit::test]
fn cancelling_stops_ten_minutes_after_the_api_expiry(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    retrying(&fake);
    open(&pairings, cx);
    cx.run_until_parked();
    close(&pairings, cx);
    let mut at_bound = 0;
    for second in 1..=2_000 {
        cx.executor().advance_clock(Duration::from_secs(1));
        cx.run_until_parked();
        if second == 900 {
            at_bound = cancels(&fake).len();
        }
    }
    assert!(at_bound > 30, "retried until then: {at_bound}");
    assert_eq!(cancels(&fake).len(), at_bound, "and not after");
}

#[gpui_kit::test]
fn a_wall_clock_set_forward_does_not_end_the_retries(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    retrying(&fake);
    open(&pairings, cx);
    cx.run_until_parked();
    close(&pairings, cx);
    cx.run_until_parked();
    assert_eq!(cancels(&fake).len(), 1, "the first DELETE answered 503");
    sleep_for(Duration::from_secs(3_600));
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert_eq!(cancels(&fake).len(), 2, "the DELETE is retried");
}

/// Counts DELETEs over `seconds` of executor time, one second at a time.
fn retry_for(seconds: u64, cx: &mut TestAppContext) {
    for _ in 0..seconds {
        cx.executor().advance_clock(Duration::from_secs(1));
        cx.run_until_parked();
    }
}

#[gpui_kit::test]
fn an_inflated_time_left_never_stretches_the_retries_past_fifteen_minutes(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    retrying(&fake);
    *fake.claimed.lock().unwrap() = Some(Duration::from_secs(86_400));
    open(&pairings, cx);
    cx.run_until_parked();
    close(&pairings, cx);
    retry_for(900, cx);
    let at_bound = cancels(&fake).len();
    retry_for(1_800, cx);
    assert_eq!(cancels(&fake).len(), at_bound, "none after 15 minutes");
}

#[gpui_kit::test]
fn renewing_cancels_the_expired_invite_even_when_connecting_fails(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    open(&pairings, cx);
    cx.run_until_parked();
    sleep_for(Duration::from_secs(600));
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Expired)));
    super::FAKE.with(|slot| *slot.borrow_mut() = None);
    open(&pairings, cx);
    cx.run_until_parked();
    assert!(matches!(
        screen(&pairings, cx),
        Some(Screen::Failed(Failure::Issue))
    ));
    assert_eq!(cancels(&fake), [FIRST]);
}
