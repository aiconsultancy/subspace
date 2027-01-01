//! The process hub keeps only the signed-in reader's live status projection.
//! A network and nick cannot establish identity: bind every read to verified
//! membership, the roster's unique channel claim and the server's stable IDs.
use std::collections::{BTreeMap, HashSet};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use gpui_kit::{App, Task};
use subspace_api_client::{
    Error,
    channel_status::{Action, ChannelStatus},
};
use subspace_client_irc::{BufferKey, Target};
mod pace;
mod polling;
mod receipts;
pub(crate) use polling::tick;

use crate::fleet::{ChannelKind, Roster};
use crate::hub::Hub;

/// Buffer target IDs start at one. Zero opens Comms, even before IRC connects.
pub(crate) const COMMS_TARGET: u64 = 0;
const MAX_OFFLINE: Duration = Duration::from_secs(600);
#[cfg(test)]
mod tests;

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Scope {
    account: Option<u64>,
    actor: String,
    selection: String,
    revision: u64,
    fleets: Vec<String>,
}

impl Scope {
    pub(crate) fn same_reader_and_fleets(&self, other: &Self) -> bool {
        self.account == other.account
            && self.actor == other.actor
            && self.selection == other.selection
            && self.fleets == other.fleets
    }

    pub(crate) fn read(hub: &Hub, cx: &App) -> Option<Self> {
        let catalog = hub.initiatives.catalog.read(cx);
        let (account, actor) = catalog.verified_for()?;
        let selected = catalog.selected()?;
        let mut fleets = selected
            .assigned_fleets()
            .map(|fleet| fleet.id.clone())
            .collect::<Vec<_>>();
        fleets.sort();
        fleets.dedup();
        (!fleets.is_empty()).then(|| Self {
            account,
            actor: actor.to_owned(),
            selection: selected.id.clone(),
            revision: catalog.revision(),
            fleets,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Route {
    pub fleet: String,
    pub ship: Option<String>,
}

fn route(roster: &Roster, channel: &str) -> Option<Route> {
    let place = roster.fleets().iter().find(|f| f.holds(channel))?;
    let ship = match roster.channel(channel)? {
        ChannelKind::Ship { captain } => Some(roster.agent(captain)?.ship_id.clone()?),
        ChannelKind::Starbase => None,
        _ => return None,
    };
    Some(Route {
        fleet: place.id.clone(),
        ship,
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Coverage {
    Current,
    Unconfirmed,
    Pending,
    Stale,
    Empty,
    Unverified,
}

/// Freshness governs the all-clear, never the number of messages.
fn coverage(read_ok: bool, status: &ChannelStatus) -> Coverage {
    if !read_ok
        || (!status.enabled && status.freshness != "empty")
        || status
            .current
            .as_ref()
            .is_some_and(|item| item.phase == "unavailable")
    {
        return Coverage::Unverified;
    }
    match status.freshness.as_str() {
        "current" | "pending" if status.current.is_none() => Coverage::Empty,
        "current"
            if status.confirmed
                && status
                    .current
                    .as_ref()
                    .is_some_and(|b| !b.generated && !b.author.trim().is_empty()) =>
        {
            Coverage::Current
        }
        "current" => Coverage::Unconfirmed,
        "pending" => Coverage::Pending,
        "stale" => Coverage::Stale,
        "empty" => Coverage::Empty,
        _ => Coverage::Unverified,
    }
}

type Items = BTreeMap<String, Vec<ChannelStatus>>;
type Reads = BTreeMap<String, Answer>;
use pace::Pace;
use receipts::Receipt;

/// What a fleet's read came back with, and when.
struct Answer {
    at: Instant,
    /// The same moment, to compare with the times in it.
    clock: DateTime<Utc>,
    read: Result<Vec<ChannelStatus>, Error>,
}

impl Answer {
    fn now(read: Result<Vec<ChannelStatus>, Error>) -> Self {
        Self {
            at: Instant::now(),
            clock: Utc::now(),
            read,
        }
    }
}

#[derive(Default)]
pub(crate) struct Feed {
    scope: Option<Scope>,
    items: Items,
    failed_reads: HashSet<String>,
    awaiting_snapshot: HashSet<String>,
    // Retain only activation while an offline snapshot expires.
    enabled: BTreeMap<String, HashSet<Option<String>>>,
    reconnected: HashSet<String>,
    pace: Pace,
    receipts: BTreeMap<String, Receipt>,
    /// When each fleet's last read ended, whatever came of it.
    checked: BTreeMap<String, Instant>,
    confirmed: BTreeMap<String, Instant>,
    fetch: Option<Task<()>>,
}

pub(crate) fn order(a: &Action, b: &Action) -> std::cmp::Ordering {
    (!a.urgent, &a.created_at, &a.id).cmp(&(!b.urgent, &b.created_at, &b.id))
}

fn transient(error: &Error) -> bool {
    error.is_unreachable() || matches!(error, Error::UnexpectedStatus(408 | 429 | 500 | 502..=599))
}

/// Keep loaded pages on a retryable failure only. The caller verifies the
/// reader, route and current briefing before installing the result.
pub(crate) fn history_page(
    result: Result<ChannelStatus, Error>,
    previous: Option<ChannelStatus>,
) -> Option<ChannelStatus> {
    let mut page = match result {
        Ok(page) if page.enabled || !page.actions.is_empty() => page,
        Ok(_) => return None,
        Err(error) => return if transient(&error) { previous } else { None },
    };
    if let Some(mut earlier) = previous {
        if page.current != earlier.current {
            return None;
        }
        earlier.history.append(&mut page.history);
        page.history = earlier.history;
    }
    Some(page)
}

impl Feed {
    fn display_coverage(&self, fleet: &str, connected: bool, status: &ChannelStatus) -> Coverage {
        match coverage(!self.failed_reads.contains(fleet), status) {
            Coverage::Current if !connected || self.awaiting_snapshot.contains(fleet) => {
                Coverage::Unconfirmed
            }
            state => state,
        }
    }

    /// A snapshot from before a reconnect cannot confirm the new session.
    pub(super) fn resync(&mut self, fleet: &str) {
        if self.items.contains_key(fleet)
            || self
                .scope
                .as_ref()
                .is_some_and(|s| s.fleets.iter().any(|f| f == fleet))
        {
            self.checked.remove(fleet);
            self.awaiting_snapshot.insert(fleet.into());
            if self.fetch.is_some() {
                self.reconnected.insert(fleet.into());
            }
        }
    }

    /// A transport failure may retain a same-reader snapshot. Refusals,
    /// invalid replies, unsupported routes and lost sessions must evict it.
    fn evict_refused(&mut self, fleet: &str, error: &Error) -> bool {
        if transient(error) {
            return false;
        }
        self.confirmed.remove(fleet);
        self.enabled.remove(fleet);
        self.items.remove(fleet).is_some()
    }

    /// Takes in one read of some or all fleets; the others keep what they
    /// had. Returns whether there is anything new to show.
    fn take_in(&mut self, reads: Reads) -> bool {
        let reconnected = std::mem::take(&mut self.reconnected);
        let mut news = !reconnected.is_empty();
        let refused = |answer: &&Answer| matches!(answer.read, Err(Error::SignInNeeded));
        if let Some(answer) = reads.values().find(refused) {
            return self.sign_in_ended(answer.at) || news;
        }
        for (fleet, answer) in reads {
            // A pre-reconnect result cannot introduce requests or announcements.
            // Honour access refusals, but retain the previous view on stale success.
            let stale = reconnected.contains(&fleet);
            if !stale {
                news |= self.checked.insert(fleet.clone(), answer.at).is_none();
            }
            if !stale || answer.read.is_err() {
                news |= self.land(fleet, answer);
            }
        }
        news
    }

    /// The refusal holds for every fleet, whichever was asked about. Each is
    /// tried again on the clock.
    fn sign_in_ended(&mut self, at: Instant) -> bool {
        let mut news = !self.items.is_empty();
        self.items.clear();
        self.confirmed.clear();
        self.enabled.clear();
        for fleet in self.scope.iter().flat_map(|scope| &scope.fleets) {
            news |= self.checked.insert(fleet.clone(), at).is_none();
            news |= self.failed_reads.insert(fleet.clone());
        }
        news
    }

    fn land(&mut self, fleet: String, answer: Answer) -> bool {
        let mut list = match answer.read {
            Ok(list) => list,
            Err(error) => {
                let evicted = self.evict_refused(&fleet, &error);
                return self.failed_reads.insert(fleet) || evicted;
            }
        };
        let routes = list
            .iter()
            .filter(|s| s.enabled)
            .map(|s| s.ship_id.clone())
            .collect();
        self.enabled.insert(fleet.clone(), routes);
        self.confirmed.insert(fleet.clone(), answer.at);
        self.pace.landed(&fleet, &mut list, answer.clock);
        let failed = self.failed_reads.remove(&fleet);
        let awaited = self.awaiting_snapshot.remove(&fleet);
        let changed = self.items.get(&fleet) != Some(&list);
        self.items.insert(fleet, list);
        failed || awaited || changed
    }

    fn expire(&mut self, now: Instant) -> bool {
        let original = self.items.len();
        self.drop_expired(now);
        self.items.len() != original
    }

    fn drop_expired(&mut self, now: Instant) {
        let mut confirmed = std::mem::take(&mut self.confirmed);
        confirmed.retain(|fleet, at| {
            self.announced(fleet) || now.saturating_duration_since(*at) < MAX_OFFLINE
        });
        self.confirmed = confirmed;
        self.items
            .retain(|fleet, _| self.confirmed.contains_key(fleet));
    }

    fn rebind(&mut self, new: Option<Scope>) {
        let Some((old, next)) = self
            .scope
            .as_ref()
            .zip(new.as_ref())
            .filter(|(old, next)| old.account == next.account && old.actor == next.actor)
        else {
            // Nothing but what is on screen outlives the reader.
            let views = std::mem::take(&mut self.pace.views);
            *self = Feed {
                scope: new,
                ..Feed::default()
            };
            self.pace.views = views;
            return;
        };
        if old.selection != next.selection || old.fleets != next.fleets {
            self.items.clear();
            self.failed_reads.clear();
            self.awaiting_snapshot.clear();
            self.confirmed.clear();
            self.enabled.clear();
        }
        self.reconnected.clear();
        self.pace.restart();
        self.scope = new;
        self.fetch = None;
        self.checked.clear();
    }

    fn follows(&self, hub: &Hub, cx: &App) -> bool {
        self.scope
            .as_ref()
            .is_some_and(|s| s.revision == hub.initiatives.catalog.read(cx).revision())
            && self.valid(hub, cx)
            && self.due(Instant::now()).is_empty()
    }

    fn valid(&self, hub: &Hub, cx: &App) -> bool {
        let catalog = hub.initiatives.catalog.read(cx);
        self.scope.as_ref().is_some_and(|s| {
            catalog.verified_for() == Some((s.account, s.actor.as_str()))
                && (s.revision == catalog.revision()
                    || Scope::read(hub, cx).is_some_and(|new| s.same_reader_and_fleets(&new)))
        })
    }

    fn item(&self, key: &Route) -> Option<&ChannelStatus> {
        self.items
            .get(&key.fleet)?
            .iter()
            .find(|item| item.ship_id == key.ship && (item.enabled || !item.actions.is_empty()))
    }

    pub(crate) fn actions(&self) -> Vec<(&str, &Action)> {
        let mut found = HashSet::new();
        let mut result: Vec<_> = self
            .items
            .iter()
            .flat_map(|(fleet, statuses)| {
                statuses
                    .iter()
                    .flat_map(|s| &s.actions)
                    .map(move |a| (fleet.as_str(), a))
            })
            .collect();
        result.sort_by(|(_, a), (_, b)| order(a, b));
        result.retain(|(f, a)| found.insert((*f, a.id.as_str())));
        result
    }
}

impl Hub {
    pub(crate) fn briefing(&self, buffer: &BufferKey, cx: &App) -> Option<(Route, &ChannelStatus)> {
        let Target::Channel(name) = &buffer.target else {
            return None;
        };
        if !self.briefings.valid(self, cx) {
            return None;
        }
        let key = route(&self.roster(&buffer.network, cx), name)?;
        let item = self.briefings.item(&key)?;
        Some((key, item))
    }

    pub(crate) fn briefing_pending(&self, buffer: &BufferKey, cx: &App) -> bool {
        if !self.is_running() && self.briefings.fetch.is_none() {
            return false;
        }
        let Target::Channel(name) = &buffer.target else {
            return false;
        };
        let Some(place) = route(&self.roster(&buffer.network, cx), name) else {
            return false;
        };
        !self.briefings.checked.contains_key(&place.fleet)
            && !self.briefings.items.contains_key(&place.fleet)
            && Scope::read(self, cx).is_some_and(|scope| scope.fleets.contains(&place.fleet))
    }

    pub(crate) fn channel_connected(&self, buffer: &BufferKey) -> bool {
        self.state.network(&buffer.network).is_some_and(|network| {
            matches!(
                network.status,
                subspace_client_irc::ConnectionStatus::Connected { .. }
            )
        })
    }

    pub(crate) fn channel_coverage(
        &self,
        buffer: &BufferKey,
        key: &Route,
        status: &ChannelStatus,
    ) -> Coverage {
        self.briefings
            .display_coverage(&key.fleet, self.channel_connected(buffer), status)
    }

    pub(crate) fn quiet(&self, buffer: &BufferKey, cx: &App) -> bool {
        let Target::Channel(name) = &buffer.target else {
            return false;
        };
        if !self.briefings.valid(self, cx) {
            return false;
        }
        let roster = self.roster(&buffer.network, cx);
        let Some(fleet) = roster.fleets().iter().find(|f| f.holds(name)) else {
            return false;
        };
        let enabled = self.briefings.enabled.get(&fleet.id);
        if matches!(roster.channel(name), Some(ChannelKind::Command)) {
            return enabled.is_some_and(|v| !v.is_empty());
        }
        route(&roster, name).is_some_and(|key| enabled.is_some_and(|v| v.contains(&key.ship)))
    }

    pub(crate) fn requests(&self, cx: &App) -> Vec<(&str, &Action)> {
        if self.briefings.valid(self, cx) {
            self.briefings.actions()
        } else {
            Vec::new()
        }
    }

    pub(crate) fn request_buffer(
        &self,
        fleet: &str,
        action: &Action,
        cx: &App,
    ) -> Option<BufferKey> {
        self.state
            .buffers()
            .filter_map(|(buffer, _)| {
                let Target::Channel(name) = &buffer.target else {
                    return None;
                };
                let key = route(&self.roster(&buffer.network, cx), name)?;
                if key.fleet != fleet {
                    return None;
                }
                if action.reference == "channel" {
                    return (key.ship == action.ship_id).then_some((false, buffer));
                }
                self.briefings
                    .item(&key)?
                    .actions
                    .contains(action)
                    .then_some((key.ship != action.ship_id, buffer))
            })
            .min_by_key(|(ship, _)| *ship)
            .map(|(_, b)| b.clone())
    }
}
