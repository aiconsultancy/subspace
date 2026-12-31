use std::time::{Duration, Instant};

use chrono::{DateTime, TimeDelta};
use gpui_kit::EntityId;
use subspace_api_client::channel_status::{ChannelStatus, ChannelUpdate};

use super::super::{Error, MAX_OFFLINE, Scope};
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

const FLEETS: [&str; 3] = ["aurora", "borealis", "corona"];

/// A reader's three fleets over ten minutes that pass at once: every fleet
/// that is due is read, and `answer` is what the API says.
struct Session {
    feed: Feed,
    now: Instant,
    /// The fleets that are announced. The others are only observed.
    operated: &'static [&'static str],
    answer: fn() -> Result<Vec<ChannelStatus>, Error>,
}

impl Session {
    fn new() -> Self {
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

    fn hear(&mut self, update: ChannelUpdate) {
        let announced = self.operated.iter().map(|fleet| fleet.to_string());
        self.feed.hear(update, announced.collect(), self.now);
    }

    fn look(&mut self) {
        self.feed.show(EntityId::from(1), true);
    }

    /// The fleets read in the next `seconds`, in order.
    fn run(&mut self, seconds: u64) -> Vec<String> {
        let mut read = Vec::new();
        for _ in 0..seconds {
            self.now += Duration::from_secs(1);
            self.feed.expire(self.now);
            let due = self.feed.due(self.now);
            self.feed.pace.begin(&due);
            for fleet in &due {
                let answer = (self.answer)();
                self.feed.apply([(fleet.clone(), answer.clone())].into());
                // The read ended at this session's time, not the computer's.
                self.feed.checked.insert(fleet.clone(), self.now);
                if let Ok(statuses) = answer {
                    self.feed.confirmed.insert(fleet.clone(), self.now);
                    let now = DateTime::UNIX_EPOCH;
                    self.feed.pace.landed(fleet, &statuses, now);
                }
            }
            read.extend(due);
        }
        read
    }
}

/// A status its officer renewed `seconds` before it was read.
fn renewed(seconds: i64) -> Result<Vec<ChannelStatus>, Error> {
    let mut status = fixture(None);
    status.checked_at = Some(DateTime::UNIX_EPOCH - TimeDelta::seconds(seconds));
    Ok(vec![status])
}

#[test]
fn ten_idle_minutes_read_the_fleets_only_as_the_stream_opens() {
    let mut session = Session::new();
    let mut reads = session.run(1).len();
    // The API ends each stream within three minutes and the next one opens.
    for _ in 0..4 {
        session.hear(ChannelUpdate::Announcing);
        reads += session.run(149).len();
        session.hear(ChannelUpdate::Lost);
        reads += session.run(1).len();
    }
    assert_eq!(reads, 3 + 4 * 3);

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
    // One that comes during a read is not covered by it.
    session.hear(changed("corona"));
    session.feed.pace.begin(&session.feed.due(session.now));
    session.hear(changed("corona"));
    assert_eq!(session.run(60), ["corona"]);
    session.hear(ChannelUpdate::AccessChanged);
    assert_eq!(session.run(60), FLEETS);
}

#[test]
fn a_fleet_the_reader_only_observes_stays_on_the_clock() {
    let mut session = Session::new();
    session.operated = &["aurora", "corona"];
    session.run(1);
    session.hear(ChannelUpdate::Announcing);
    assert_eq!(session.run(1), FLEETS);
    assert_eq!(session.run(60), ["borealis"; 4]);
    // The reader's part in a fleet changes with their access.
    session.operated = &["borealis"];
    session.hear(ChannelUpdate::AccessChanged);
    assert_eq!(session.run(1), FLEETS);
    assert_eq!(session.run(15), ["aurora", "corona"]);
}

#[test]
fn a_status_on_screen_is_read_again_before_its_officer_is_overdue() {
    let mut session = Session::new();
    session.answer = || renewed(100);
    session.look();
    session.sign_in("bob");
    session.run(1);
    session.hear(ChannelUpdate::Announcing);
    assert_eq!(session.run(1), FLEETS);
    assert!(session.run(79).is_empty(), "the lease has 80 seconds left");
    session.answer = || renewed(179);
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
