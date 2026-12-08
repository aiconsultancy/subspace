use super::{PhonePairings, Screen, Showing, coordinator, install};
use crate::pairing_settings::phone::{Cancelled, Failure, Issued, LIFETIME, Link, Status};
use crate::pairing_settings::phone_api::PairingApi;
use crate::pairing_settings::retained_page;
use gpui_kit::{Context, Entity, IntoElement, Render, TestAppContext, Window, div};
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use subspace_framework::core::Secret;
use uuid::Uuid;

/// A fake API: invites are numbered from 1, and every call is recorded.
#[derive(Default)]
pub(super) struct Fake {
    pub(super) issued: Mutex<u128>,
    pub(super) cancels: Mutex<Vec<Uuid>>,
    pub(super) cancel_outcomes: Mutex<VecDeque<Cancelled>>,
    pub(super) statuses: Mutex<VecDeque<Status>>,
    pub(super) expired: Mutex<bool>,
    pub(super) failure: Mutex<Option<Failure>>,
    /// The next requests fail before the API creates an invite.
    pub(super) post_fails: Mutex<bool>,
    /// The time left the API claims, when not the usual lifetime.
    pub(super) claimed: Mutex<Option<Duration>>,
}

struct Api(Arc<Fake>);

impl PairingApi for Api {
    fn issue(&self, _: Option<&str>) -> Issued {
        if *self.0.post_fails.lock().unwrap() {
            return Issued::failed(Failure::Issue);
        }
        let mut issued = self.0.issued.lock().unwrap();
        *issued += 1;
        let id = Uuid::from_u128(*issued);
        let time_left = if *self.0.expired.lock().unwrap() {
            Duration::ZERO
        } else {
            self.0.claimed.lock().unwrap().unwrap_or(LIFETIME)
        };
        Issued {
            invite: Some(id),
            time_left,
            link: match *self.0.failure.lock().unwrap() {
                Some(failure) => Err(failure),
                None => Ok(Link {
                    link: Secret::new(LINK),
                    sign_in_only: false,
                }),
            },
        }
    }

    fn status(&self, _: Uuid) -> Status {
        self.0
            .statuses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Status::Pending)
    }

    fn cancel(&self, id: Uuid) -> Cancelled {
        self.0.cancels.lock().unwrap().push(id);
        self.0
            .cancel_outcomes
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Cancelled::Settled)
    }
}

pub(super) const LINK: &str = "subspace://pair#v=1";

thread_local! {
    static FAKE: RefCell<Option<Arc<Fake>>> = const { RefCell::new(None) };
    /// How far the fake wall clock runs ahead of the real one.
    static WALL_AHEAD: Cell<Duration> = const { Cell::new(Duration::ZERO) };
}

pub(super) fn wall() -> SystemTime {
    SystemTime::now() + WALL_AHEAD.with(Cell::get)
}

/// As if the Mac slept: the wall clock moves, the monotonic clock does not.
pub(super) fn sleep_for(duration: Duration) {
    WALL_AHEAD.with(|ahead| ahead.set(ahead.get() + duration));
}

pub(super) fn connect() -> Option<Arc<dyn PairingApi>> {
    let fake = FAKE.with(|fake| fake.borrow().clone())?;
    let api: Arc<dyn PairingApi> = Arc::new(Api(fake));
    Some(api)
}

pub(super) fn start(cx: &mut TestAppContext) -> (Arc<Fake>, Entity<PhonePairings>) {
    let fake = Arc::new(Fake::default());
    FAKE.with(|slot| *slot.borrow_mut() = Some(fake.clone()));
    WALL_AHEAD.with(|ahead| ahead.set(Duration::ZERO));
    let pairings = cx.update(|cx| install(connect, wall, cx));
    (fake, pairings)
}

pub(super) fn open(pairings: &Entity<PhonePairings>, cx: &mut TestAppContext) {
    pairings.update(cx, |pairings, cx| pairings.open(None, cx));
}

pub(super) fn close(pairings: &Entity<PhonePairings>, cx: &mut TestAppContext) {
    pairings.update(cx, |pairings, cx| pairings.close(cx));
}

pub(super) fn screen(pairings: &Entity<PhonePairings>, cx: &mut TestAppContext) -> Option<Screen> {
    pairings.read_with(cx, |pairings, cx| pairings.screen(cx))
}

pub(super) fn cancels(fake: &Fake) -> Vec<Uuid> {
    fake.cancels.lock().unwrap().clone()
}

pub(super) const FIRST: Uuid = Uuid::from_u128(1);
const SECOND: Uuid = Uuid::from_u128(2);

#[gpui_kit::test]
fn close_cancels_the_shown_invite(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    open(&pairings, cx);
    cx.run_until_parked();
    assert!(matches!(
        screen(&pairings, cx),
        Some(Screen::Showing(Showing { qr: Some(_), .. }))
    ));
    close(&pairings, cx);
    assert!(screen(&pairings, cx).is_none(), "Close never waits");
    cx.run_until_parked();
    assert_eq!(cancels(&fake), [FIRST]);
    assert!(pairings.read_with(cx, |pairings, _| pairings.gate_is_empty()));
}

pub(super) struct Blank;

impl Render for Blank {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

#[gpui_kit::test]
fn closing_the_settings_window_cancels_the_shown_invite(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    let window = cx.add_window(|_, _| Blank);
    let view = window
        .update(cx, |_, window, cx| retained_page(window, cx))
        .unwrap();
    open(&pairings, cx);
    cx.run_until_parked();
    assert!(cancels(&fake).is_empty());
    assert!(
        matches!(screen(&pairings, cx), Some(Screen::Showing(_))),
        "showing before close"
    );
    window
        .update(cx, |_, window, _| window.remove_window())
        .unwrap();
    drop(view);
    // Releasing an entity takes effect when the app next flushes its effects.
    cx.update(|_| {});
    cx.run_until_parked();
    assert!(screen(&pairings, cx).is_none(), "closed");
    assert_eq!(cancels(&fake), [FIRST]);
}

#[gpui_kit::test]
fn an_invite_that_arrives_after_closing_is_cancelled(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    open(&pairings, cx);
    close(&pairings, cx);
    cx.run_until_parked();
    assert_eq!(*fake.issued.lock().unwrap(), 1);
    assert_eq!(cancels(&fake), [FIRST]);
    assert!(screen(&pairings, cx).is_none());
}

#[gpui_kit::test]
fn reopening_waits_for_the_earlier_request_and_cancels_its_invite(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    open(&pairings, cx);
    close(&pairings, cx);
    open(&pairings, cx);
    assert!(matches!(screen(&pairings, cx), Some(Screen::Creating)));
    cx.run_until_parked();
    assert_eq!(*fake.issued.lock().unwrap(), 2);
    assert_eq!(cancels(&fake), [FIRST]);
    close(&pairings, cx);
    cx.run_until_parked();
    assert_eq!(cancels(&fake), [FIRST, SECOND]);
}

#[gpui_kit::test]
fn an_invite_that_cannot_be_shown_is_cancelled(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    *fake.failure.lock().unwrap() = Some(Failure::MissingKey);
    open(&pairings, cx);
    cx.run_until_parked();
    assert!(matches!(
        screen(&pairings, cx),
        Some(Screen::Failed(Failure::MissingKey))
    ));
    assert_eq!(cancels(&fake), [FIRST]);
    assert!(pairings.read_with(cx, |pairings, _| pairings.gate_is_empty()));
}

#[gpui_kit::test]
fn cancellation_retries_until_the_api_settles_it(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    fake.cancel_outcomes
        .lock()
        .unwrap()
        .extend([Cancelled::Retry, Cancelled::Retry]);
    open(&pairings, cx);
    cx.run_until_parked();
    close(&pairings, cx);
    cx.run_until_parked();
    assert_eq!(cancels(&fake).len(), 1);
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert_eq!(cancels(&fake).len(), 2);
    cx.executor().advance_clock(Duration::from_secs(2));
    cx.run_until_parked();
    assert_eq!(cancels(&fake), [FIRST, FIRST, FIRST]);
    cx.executor().advance_clock(Duration::from_secs(60));
    cx.run_until_parked();
    assert_eq!(
        cancels(&fake).len(),
        3,
        "a settled invite is not cancelled again"
    );
}

#[gpui_kit::test]
fn the_deadline_reads_the_status_once_more_before_expiring(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    *fake.expired.lock().unwrap() = true;
    open(&pairings, cx);
    cx.run_until_parked();
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Expired)));

    close(&pairings, cx);
    fake.statuses.lock().unwrap().push_back(Status::Redeemed {
        label: Some("Fixture phone".into()),
    });
    open(&pairings, cx);
    cx.run_until_parked();
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    assert!(matches!(
        screen(&pairings, cx),
        Some(Screen::Paired(Some(label))) if label == "Fixture phone"
    ));
}

#[gpui_kit::test]
fn the_status_poll_shows_paired(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    open(&pairings, cx);
    cx.run_until_parked();
    fake.statuses
        .lock()
        .unwrap()
        .push_back(Status::Redeemed { label: None });
    cx.executor().advance_clock(Duration::from_secs(3));
    cx.run_until_parked();
    assert!(matches!(screen(&pairings, cx), Some(Screen::Paired(None))));
    close(&pairings, cx);
    cx.run_until_parked();
    assert!(cancels(&fake).is_empty(), "a used invite is not cancelled");
}

#[gpui_kit::test]
fn the_coordinator_is_shared_across_pages(cx: &mut TestAppContext) {
    let (_, pairings) = start(cx);
    let same = cx.update(coordinator);
    assert_eq!(same.entity_id(), pairings.entity_id());
}

#[gpui_kit::test]
fn quitting_cancels_the_shown_invite(cx: &mut TestAppContext) {
    let (fake, pairings) = start(cx);
    cx.update(|cx| cx.on_app_quit(super::cancel_on_quit).detach());
    open(&pairings, cx);
    cx.run_until_parked();
    cx.quit();
    assert_eq!(cancels(&fake), [FIRST]);
}

mod page;
mod timing;
