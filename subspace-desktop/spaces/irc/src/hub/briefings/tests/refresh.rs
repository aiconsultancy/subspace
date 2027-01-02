use std::time::{Duration, Instant};

use chrono::{DateTime, TimeDelta};
use gpui_kit::EntityId;
use subspace_api_client::channel_status::{ChannelStatus, ChannelUpdate};

use super::super::{Answer, Error, MAX_OFFLINE, Scope};
use super::{Coverage, Feed, fixture};

#[test]
fn reconnect_waits_for_a_new_snapshot_without_losing_questions() {
    let mut feed = Feed::default();
    let mut ship = fixture(Some("s-lark"));
    ship.confirmed = true;
    ship.current.as_mut().unwrap().generated = false;
    let update = || [("fleet".into(), Ok(vec![ship.clone()]))].into();
    assert!(feed.apply(update()));
    assert!(!feed.failed_reads.contains("fleet"));
    assert_eq!(
        feed.display_coverage("fleet", false, &ship),
        Coverage::Unconfirmed
    );
    feed.resync("personal");
    assert!(!feed.failed_reads.contains("fleet"));
    assert!(feed.checked.contains_key("fleet"));
    feed.resync("fleet");
    assert!(!feed.checked.contains_key("fleet"));
    assert_eq!(
        feed.display_coverage("fleet", true, &ship),
        Coverage::Unconfirmed
    );
    assert_eq!(feed.actions().len(), 1);
    feed.reconnected.insert("fleet".into());
    let mut stale = ship.clone();
    stale.actions[0].id = "already-resolved".into();
    assert!(feed.apply([("fleet".into(), Ok(vec![stale]))].into()));
    assert_eq!(feed.actions()[0].1.id, ship.actions[0].id);
    assert_eq!(
        feed.display_coverage("fleet", true, &ship),
        Coverage::Unconfirmed
    );
    assert!(feed.apply([("fleet".into(), Err(Error::Network))].into()));
    assert_eq!(
        feed.display_coverage("fleet", true, &ship),
        Coverage::Unverified
    );
    feed.resync("fleet");
    feed.reconnected.insert("fleet".into());
    assert!(feed.apply(update()));
    assert_eq!(
        feed.display_coverage("fleet", true, &ship),
        Coverage::Unverified
    );
    assert_eq!(feed.actions().len(), 1);
    assert!(feed.apply(update()));
    assert_eq!(
        feed.display_coverage("fleet", true, &ship),
        Coverage::Current
    );
}

#[test]
fn keep_only_same_reader_data_on_transient_failures() {
    let update = |error| {
        let mut feed = Feed::default();
        feed.apply([("fleet".into(), Ok(vec![fixture(None)]))].into());
        assert!(feed.apply([("fleet".into(), Err(error))].into()));
        feed.items
    };
    let offline = update(Error::Network);
    assert_eq!(offline["fleet"], [fixture(None)]);
    for failure in [
        Error::SignInNeeded,
        Error::Forbidden,
        Error::NotFound,
        Error::Unsupported,
        Error::InvalidResponse,
    ] {
        assert!(update(failure).is_empty());
    }
}

pub(super) const FLEETS: [&str; 3] = ["aurora", "borealis", "corona"];

/// A reader's three fleets over time that passes at once, with Channels out
/// of sight until [`Session::look`]: every fleet that is due is read, and
/// `answer` is what the API says.
pub(super) struct Session {
    pub(super) feed: Feed,
    now: Instant,
    /// The fleets that are announced. The others are only observed.
    operated: &'static [&'static str],
    answer: fn() -> Result<Vec<ChannelStatus>, Error>,
}

impl Session {
    pub(super) fn new() -> Self {
        let mut session = Self {
            feed: Feed::default(),
            now: Instant::now(),
            operated: &FLEETS,
            answer: || Ok(vec![fixture(None)]),
        };
        session.sign_in("alice");
        session
    }

    fn sign_in(&mut self, actor: &str) {
        self.feed.rebind(Some(Scope {
            account: Some(1),
            actor: actor.into(),
            selection: "first".into(),
            revision: 1,
            fleets: FLEETS.map(String::from).into(),
        }));
    }

    pub(super) fn hear(&mut self, update: ChannelUpdate) {
        if self.feed.hear(update, self.now) {
            let operated = self.operated.iter().map(|fleet| fleet.to_string());
            self.feed.pace.operated = Some(operated.collect());
        }
    }

    fn look(&mut self) {
        self.feed.show(EntityId::from(1), true);
    }

    /// The fleets read in the next `seconds`, in order.
    pub(super) fn run(&mut self, seconds: u64) -> Vec<String> {
        let mut read = Vec::new();
        for _ in 0..seconds {
            self.now += Duration::from_secs(1);
            self.feed.expire(self.now);
            let due = self.feed.due(self.now);
            self.feed.pace.begin(&due);
            for fleet in &due {
                self.land(fleet);
            }
            read.extend(due);
        }
        read
    }

    /// The reply to a read of `fleet`.
    fn land(&mut self, fleet: &str) {
        let answer = self.answered();
        self.feed.take_in([(fleet.into(), answer)].into());
    }

    /// What the API says at this session's time, not the computer's.
    fn answered(&self) -> Answer {
        Answer {
            at: self.now,
            clock: DateTime::UNIX_EPOCH,
            read: (self.answer)(),
        }
    }
}

/// A status its officer renewed `seconds` before it was read.
fn renewed(seconds: i64) -> Result<Vec<ChannelStatus>, Error> {
    let mut status = fixture(None);
    status.checked_at = Some(DateTime::UNIX_EPOCH - TimeDelta::seconds(seconds));
    Ok(vec![status])
}

/// The reads of `streams` of three minutes each, when `full` says which of
/// them may have missed something.
fn idle(streams: usize, full: fn(usize) -> bool) -> usize {
    let mut session = Session::new();
    let mut reads = session.run(1).len();
    for stream in 0..streams {
        session.hear(if full(stream) {
            ChannelUpdate::Announcing
        } else {
            ChannelUpdate::Resumed
        });
        reads += session.run(179).len();
        session.hear(ChannelUpdate::Lost);
        reads += session.run(1).len();
    }
    assert_eq!(session.feed.items.len(), 3);
    reads
}

#[test]
fn idle_out_of_sight_the_fleets_are_read_only_when_something_may_be_missed() {
    // Ten minutes, and an hour with a full read every 15 minutes.
    assert_eq!(idle(4, |stream| stream == 0), 3 + 3);
    assert_eq!(idle(20, |stream| stream % 5 == 0), 3 + 4 * 3);
    // An API that cannot say what was missed.
    assert_eq!(idle(4, |_| true), 3 + 4 * 3);
    assert_eq!(idle(20, |_| true), 3 + 20 * 3);
    // Without announcements, as on an older API, the clock stays.
    assert_eq!(Session::new().run(600).len(), 40 * 3);
}

#[test]
fn an_announcement_reads_its_own_fleet_once_for_a_burst() {
    let mut session = Session::new();
    session.run(1);
    session.hear(ChannelUpdate::Announcing);
    session.run(60);
    let changed = |fleet: &str| ChannelUpdate::Changed(fleet.into());
    session.hear(changed("borealis"));
    session.hear(changed("borealis"));
    session.hear(changed("elsewhere"));
    assert_eq!(session.run(60), ["borealis"]);
    session.hear(ChannelUpdate::AccessChanged);
    assert_eq!(session.run(60), FLEETS);
}

#[test]
fn an_announcement_during_a_read_is_not_covered_by_its_reply() {
    let mut session = Session::new();
    session.run(1);
    session.hear(ChannelUpdate::Announcing);
    session.run(60);
    let changed = || ChannelUpdate::Changed("corona".into());
    session.hear(changed());
    session.feed.pace.begin(&["corona".into()]);
    session.hear(changed());
    session.land("corona");
    assert_eq!(session.run(60), ["corona"]);
}

#[test]
fn a_renewal_alone_is_nothing_new_to_show() {
    let mut feed = Feed::default();
    let mut read = |seconds| feed.apply([("fleet".into(), renewed(seconds))].into());
    assert!(read(100));
    assert!(!read(10));
}

#[test]
fn a_fleet_the_reader_only_observes_stays_on_the_clock() {
    let mut session = Session::new();
    session.operated = &[];
    session.run(1);
    session.hear(ChannelUpdate::Announcing);
    assert_eq!(session.run(1), FLEETS);
    assert_eq!(session.run(15), FLEETS);
    let asks = session.feed.hear(ChannelUpdate::Resumed, session.now);
    assert!(!asks, "that they operate none is known");
    // The reader's part in a fleet changes with their access.
    session.operated = &["borealis"];
    session.hear(ChannelUpdate::AccessChanged);
    assert_eq!(session.run(1), FLEETS);
    assert_eq!(session.run(15), ["aurora", "corona"]);

    // A stream that drops holds back the clock of its own fleets alone.
    session.run(10);
    session.hear(ChannelUpdate::Lost);
    assert_eq!(session.run(5), ["aurora", "corona"]);
    assert!(session.run(9).is_empty());
    assert_eq!(session.run(1), ["borealis"]);
    // Nobody knew which they were, so the next stream asks.
    session.feed.pace.operated = None;
    session.operated = &FLEETS;
    session.hear(ChannelUpdate::Resumed);
    assert!(session.run(60).is_empty());
}

#[test]
fn a_stream_that_drops_does_not_put_off_a_retry() {
    let mut session = Session::new();
    session.run(1);
    session.hear(ChannelUpdate::Announcing);
    session.run(1);
    session.answer = || Err(Error::Network);
    session.hear(ChannelUpdate::Changed("corona".into()));
    assert_eq!(session.run(1), ["corona"]);
    assert!(session.run(9).is_empty());
    session.hear(ChannelUpdate::Lost);
    assert!(session.run(5).is_empty());
    assert_eq!(session.run(1), ["corona"]);
    assert!(session.run(8).is_empty());
    assert_eq!(session.run(1), ["aurora", "borealis"]);
}

#[test]
fn a_slow_fleet_does_not_put_off_one_that_answered_before_it() {
    let mut session = Session::new();
    session.look();
    session.run(1);
    session.hear(ChannelUpdate::Announcing);
    session.run(1);
    session.answer = || renewed(100);
    let aurora = session.answered();
    session.now += Duration::from_secs(100);
    let corona = session.answered();
    let reads = [("aurora".into(), aurora), ("corona".into(), corona)];
    session.feed.take_in(reads.into());
    assert_eq!(session.run(1), ["aurora"], "its lease ran out meanwhile");
}

#[test]
fn a_status_on_screen_is_read_again_just_after_its_officer_is_overdue() {
    let mut session = Session::new();
    session.answer = || renewed(100);
    session.look();
    session.sign_in("bob");
    session.run(1);
    session.hear(ChannelUpdate::Announcing);
    assert_eq!(session.run(1), FLEETS);
    assert!(session.run(84).is_empty(), "the lease has 80 seconds left");
    // By the server's clock, which is a little behind, it still holds.
    session.answer = || renewed(180);
    assert_eq!(session.run(1), FLEETS);
    assert!(session.run(14).is_empty(), "never sooner than the clock");
    session.answer = || renewed(10);
    assert_eq!(session.run(1), FLEETS);
    assert!(session.run(119).is_empty());
    // One already overdue has nothing left to run out.
    session.answer = || renewed(400);
    assert_eq!(session.run(1), FLEETS);
    assert!(session.run(119).is_empty());
    assert_eq!(session.run(1), FLEETS);

    // Off screen its age is no reason to read; coming back is.
    session.feed.show(EntityId::from(1), false);
    assert!(session.run(600).is_empty());
    session.look();
    assert_eq!(session.run(1), FLEETS);
}

#[test]
fn a_quiet_stream_keeps_the_statuses_and_a_failed_read_does_not() {
    let mut session = Session::new();
    session.run(1);
    session.hear(ChannelUpdate::Announcing);
    session.run(1);
    let offline = MAX_OFFLINE.as_secs();
    assert!(session.run(2 * offline).is_empty());
    session.hear(ChannelUpdate::Lost);
    session.answer = || Err(Error::Network);
    assert!(session.run(14).is_empty(), "the next stream comes first");
    assert_eq!(session.run(1), FLEETS);
    assert_eq!(session.feed.items.len(), 3);

    // The stream says nothing of a fleet that cannot be read.
    session.hear(ChannelUpdate::Announcing);
    assert_eq!(session.run(16).len(), 2 * 3);
    session.run(offline);
    assert!(session.feed.items.is_empty());
}
