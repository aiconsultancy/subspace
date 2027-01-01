//! When to read a fleet's statuses again. A fleet whose changes the API
//! announces is read when it is announced, and by age only where a person can
//! see it. Any other fleet is read on a clock.
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use gpui_kit::{EntityId, Task};
use subspace_api_client::channel_status::{ChannelStatus, ChannelUpdate};

use super::{Feed, Scope};

/// Changes that come in a burst share one read.
const BURST: Duration = Duration::from_secs(1);
/// How often a fleet is read while nothing announces its changes, or its
/// last read failed.
pub(super) const POLL: Duration = Duration::from_secs(15);
/// How old a status on screen may get while its changes are announced.
const RECOVERY: Duration = Duration::from_secs(120);
/// An officer that has not renewed its status for three minutes is overdue.
/// The server says so by its own clock, so the read comes a little later.
const LEASE: Duration = Duration::from_secs(180 + 5);

#[derive(Default)]
pub(super) struct Pace {
    /// Whether the stream announces changes at the moment. An older API's
    /// never does.
    announcing: bool,
    /// The fleets that it announces to this person, which can be none, once
    /// that is known.
    pub(super) operated: Option<BTreeSet<String>>,
    /// When it stopped announcing each of them. It opens again within seconds,
    /// so their clock starts here and not at their last read, which may be
    /// long ago.
    lost: BTreeMap<String, Instant>,
    /// Fleets that changed since their last read began.
    changed: BTreeSet<String>,
    /// How old the last read of a fleet may get on screen.
    recovery: BTreeMap<String, Duration>,
    /// The Channels views in front.
    pub(super) views: HashSet<EntityId>,
    pub(super) stream: Option<Task<()>>,
    /// The read of the operated fleets.
    pub(super) roles: Option<Task<()>>,
    /// The read of how many requests wait.
    pub(super) counts: Option<Task<()>>,
}

/// How long a read at `now` holds without a word from the API: until the
/// first lease it found runs out, if that is before [`RECOVERY`].
fn recovery(statuses: &[ChannelStatus], now: DateTime<Utc>) -> Duration {
    statuses
        .iter()
        .filter(|status| status.freshness != "unverified")
        .filter_map(|status| (status.checked_at? + LEASE - now).to_std().ok())
        // One that has run out by this clock but not by the server's shows
        // that the clocks differ, and says nothing about the next.
        .filter(|left| !left.is_zero())
        .map(|left| left.max(POLL))
        .fold(RECOVERY, Duration::min)
}

impl Pace {
    /// Forgets what is due, as when other fleets are followed, and keeps the
    /// person's stream.
    pub(super) fn restart(&mut self) {
        self.changed.clear();
        self.recovery.clear();
    }

    pub(super) fn begin(&mut self, fleets: &[String]) {
        self.changed.retain(|fleet| !fleets.contains(fleet));
    }

    /// Takes the renewal times out of `statuses`: they only pace the reads,
    /// and a renewal alone is nothing new to show.
    pub(super) fn landed(
        &mut self,
        fleet: &str,
        statuses: &mut [ChannelStatus],
        now: DateTime<Utc>,
    ) {
        self.recovery
            .insert(fleet.to_owned(), recovery(statuses, now));
        for status in statuses {
            status.checked_at = None;
        }
    }
}

impl Feed {
    /// Coalesce bursts. A signal received during a read schedules one more read.
    pub(crate) fn source_changed(&mut self) {
        let fleets = self.scope.iter().flat_map(|scope| &scope.fleets);
        self.pace.changed.extend(fleets.cloned());
    }

    /// Notes whether `view` shows Channels. Opening or returning to it reads
    /// every fleet: what is no longer on screen is not kept by age.
    pub(crate) fn show(&mut self, view: EntityId, shown: bool) {
        if !shown {
            self.pace.views.remove(&view);
        } else if self.pace.views.insert(view) {
            self.source_changed();
        }
    }

    /// Takes in `update`. Returns whether the operated fleets may have
    /// changed and should be read.
    pub(super) fn hear(&mut self, update: ChannelUpdate, now: Instant) -> bool {
        match update {
            ChannelUpdate::Announcing => {
                self.pace.announcing = true;
                self.pace.lost.clear();
                self.source_changed();
                return true;
            }
            ChannelUpdate::AccessChanged => {
                // A reply asked for before the change is not shown.
                self.fetch = None;
                self.reconnected.clear();
                self.source_changed();
                return self.pace.announcing;
            }
            ChannelUpdate::Changed(fleet) => self.fleet_changed(fleet),
            ChannelUpdate::Lost => self.stop_announcing(now),
            ChannelUpdate::Resumed => {
                self.pace.announcing = true;
                self.pace.lost.clear();
                // A read of them that failed is tried again.
                return self.pace.operated.is_none();
            }
        }
        false
    }

    /// Reads a fleet again that shows another number of requests than `counts`.
    pub(super) fn compare(&mut self, counts: &BTreeMap<String, usize>) {
        let shown = self.actions();
        let shown = |fleet: &str| shown.iter().filter(|(id, _)| *id == fleet).count();
        let differ = counts
            .iter()
            .filter(|(fleet, count)| shown(fleet) != **count);
        let differ: Vec<_> = differ.map(|(fleet, _)| fleet.clone()).collect();
        for fleet in differ {
            self.fleet_changed(fleet);
        }
    }

    fn fleet_changed(&mut self, fleet: String) {
        let followed = |scope: &Scope| scope.fleets.contains(&fleet);
        if self.scope.as_ref().is_some_and(followed) {
            self.pace.changed.insert(fleet);
        }
    }

    fn stop_announcing(&mut self, now: Instant) {
        // Until now the API's silence confirmed what was read.
        let mut confirmed = std::mem::take(&mut self.confirmed);
        for (fleet, at) in &mut confirmed {
            if self.announced(fleet) {
                *at = now;
                self.pace.lost.insert(fleet.clone(), now);
            }
        }
        self.confirmed = confirmed;
        self.pace.announcing = false;
    }

    /// Whether the API would have said so, had `fleet` changed since its read.
    pub(super) fn announced(&self, fleet: &str) -> bool {
        let pace = &self.pace;
        let operated = pace.operated.as_ref();
        pace.announcing
            && operated.is_some_and(|fleets| fleets.contains(fleet))
            && !self.failed_reads.contains(fleet)
    }

    /// The fleets to read now.
    pub(super) fn due(&self, now: Instant) -> Vec<String> {
        let fleets = self.scope.iter().flat_map(|scope| &scope.fleets);
        fleets
            .filter(|fleet| self.fleet_due(fleet, now))
            .cloned()
            .collect()
    }

    fn fleet_due(&self, fleet: &str, now: Instant) -> bool {
        let Some(&checked) = self.checked.get(fleet) else {
            return true;
        };
        let pace = &self.pace;
        let (from, delay) = if pace.changed.contains(fleet) {
            (checked, BURST)
        } else if !self.announced(fleet) {
            let lost = pace.lost.get(fleet);
            (lost.map_or(checked, |lost| checked.max(*lost)), POLL)
        } else if pace.views.is_empty() {
            return false;
        } else {
            let recovery = pace.recovery.get(fleet).copied();
            (checked, recovery.unwrap_or(RECOVERY))
        };
        now.saturating_duration_since(from) >= delay
    }
}
