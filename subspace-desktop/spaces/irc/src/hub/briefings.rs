//! The process hub keeps only the signed-in reader's live status projection.
//! A network and nick cannot establish identity: bind every read to verified
//! membership, the roster's unique channel claim and the server's stable IDs.
use std::collections::{BTreeMap, HashSet};
use std::time::{Duration, Instant};

use gpui_kit::{App, Task};
use subspace_api_client::{
    Error,
    channel_status::{Action, ChannelStatus},
};
use subspace_client_irc::{BufferKey, Target};
mod polling;
pub(crate) use polling::tick;

use crate::fleet::{ChannelKind, Roster};
use crate::hub::Hub;

/// Buffer target IDs start at one. Zero opens Comms, even before IRC connects.
pub(crate) const COMMS_TARGET: u64 = 0;
const MAX_OFFLINE: Duration = Duration::from_secs(600);
const REFRESH: Duration = Duration::from_secs(15);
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

impl Coverage {
    fn verified(self) -> bool {
        matches!(
            self,
            Self::Current | Self::Unconfirmed | Self::Pending | Self::Stale
        )
    }
}

/// Unknown states must never silence the only available copy of a message.
fn coverage(online: bool, status: &ChannelStatus) -> Coverage {
    if !online
        || !status.enabled
        || status
            .current
            .as_ref()
            .is_some_and(|item| item.phase == "unavailable")
    {
        return Coverage::Unverified;
    }
    if status.current.is_none() {
        return Coverage::Empty;
    }
    match status.freshness.as_str() {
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
type Alert = (String, String, bool);

fn alert(fleet: &str, item: &Action) -> Alert {
    (fleet.to_owned(), item.id.clone(), item.urgent)
}

#[derive(Default)]
pub(crate) struct Feed {
    scope: Option<Scope>,
    items: Items,
    failed_reads: HashSet<String>,
    reconnected: HashSet<String>,
    refresh_requested: bool,
    // Keep only identifiers so resolving an action cannot resurrect its
    // earlier IRC copies. Drop on a reader change or deactivation.
    decisions: BTreeMap<String, HashSet<String>>,
    seen: HashSet<Alert>,
    announced: HashSet<Alert>,
    checked: Option<Instant>,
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
        Ok(page) if page.enabled => page,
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

/// A transport failure may retain a same-reader snapshot. Refusals,
/// invalid replies, unsupported routes and lost sessions must evict it.
fn refresh(previous: &Items, reads: BTreeMap<String, Result<Vec<ChannelStatus>, Error>>) -> Items {
    reads
        .into_iter()
        .filter_map(|(fleet, result)| {
            let values = match result {
                Ok(values) => values,
                Err(error) if transient(&error) => previous.get(&fleet)?.clone(),
                Err(_) => return None,
            };
            Some((fleet, values))
        })
        .collect()
}

impl Feed {
    /// Coalesce bursts. A signal received during a read schedules one more read.
    pub(crate) fn source_changed(&mut self) {
        self.refresh_requested = true;
    }

    fn refresh_due(&self, now: Instant) -> bool {
        let delay = if self.refresh_requested {
            Duration::from_secs(1)
        } else {
            REFRESH
        };
        self.checked
            .is_none_or(|t| now.saturating_duration_since(t) >= delay)
    }

    /// A snapshot from before a reconnect cannot confirm the new session.
    pub(super) fn resync(&mut self, fleet: &str) {
        if self.items.contains_key(fleet)
            || self
                .scope
                .as_ref()
                .is_some_and(|s| s.fleets.iter().any(|f| f == fleet))
        {
            self.checked = None;
            self.failed_reads.insert(fleet.into());
            if self.fetch.is_some() {
                self.reconnected.insert(fleet.into());
            }
        }
    }

    fn evict_refused(&mut self, fleet: &str, error: &Error) -> bool {
        if transient(error) {
            return false;
        }
        self.confirmed.remove(fleet);
        self.decisions.remove(fleet);
        self.items.remove(fleet).is_some()
    }

    fn apply(&mut self, mut reads: BTreeMap<String, Result<Vec<ChannelStatus>, Error>>) -> bool {
        // A pre-reconnect result cannot introduce requests or announcements.
        // Honour access refusals, but retain the previous view on stale success.
        reads.retain(|fleet, result| result.is_err() || !self.reconnected.contains(fleet));
        let failed = reads
            .iter()
            .filter(|(_, read)| read.is_err())
            .map(|(fleet, _)| fleet.clone())
            .collect();
        let changed = self.failed_reads != failed;
        self.failed_reads = failed;
        self.record_success(&reads);
        let mut result = refresh(&self.items, reads);
        for fleet in &self.reconnected {
            if !self.failed_reads.contains(fleet)
                && let Some(previous) = self.items.get(fleet)
            {
                result.insert(fleet.clone(), previous.clone());
            }
        }
        self.confirmed.retain(|fleet, _| result.contains_key(fleet));
        let installed = self.install(result);
        if !self.reconnected.is_empty() {
            self.checked = None;
            self.failed_reads.extend(self.reconnected.drain());
            return true;
        }
        installed || changed
    }

    fn record_success(&mut self, reads: &BTreeMap<String, Result<Vec<ChannelStatus>, Error>>) {
        for (fleet, result) in reads {
            if result.is_ok() {
                self.confirmed.insert(fleet.clone(), Instant::now());
            }
        }
    }

    fn install(&mut self, result: Items) -> bool {
        let first = self.checked.replace(Instant::now()).is_none();
        if first || self.items != result {
            self.remember_decisions(&result);
            self.items = result;
            return true;
        }
        false
    }

    fn remember_decisions(&mut self, items: &Items) {
        self.decisions.retain(|fleet, _| {
            items
                .get(fleet)
                .is_some_and(|list| list.iter().any(|s| s.enabled))
        });
        for (fleet, list) in items {
            let ids = list
                .iter()
                .filter(|s| s.enabled)
                .flat_map(|s| &s.actions)
                .filter(|action| action.kind == "decision")
                .map(|action| action.reference.clone());
            self.decisions.entry(fleet.clone()).or_default().extend(ids);
        }
    }

    fn covered(&self, fleet: &str, status: &ChannelStatus) -> bool {
        coverage(!self.failed_reads.contains(fleet), status).verified()
    }

    /// A shared room can relay progress for ships at different rollout
    /// stages. Only silence an author whose own status is available.
    pub(super) fn covers(&self, roster: &Roster, nick: &str, fleet: &str) -> bool {
        let Some(agent) = roster.agent(nick) else {
            return false;
        };
        let Some(key) = agent
            .channel
            .as_deref()
            .and_then(|name| route(roster, name))
        else {
            return false;
        };
        key.fleet == fleet
            && key.ship == agent.ship_id
            && self.item(&key).is_some_and(|s| self.covered(fleet, s))
    }

    /// Legacy officer roots predate typed progress. Only a newer confirmed
    /// briefing from that same channel can replace their attention signal.
    pub(super) fn supersedes(
        &self,
        roster: &Roster,
        nick: &str,
        channel: &str,
        sent: chrono::DateTime<chrono::Utc>,
    ) -> bool {
        let Some(agent) = roster.agent(nick) else {
            return false;
        };
        if agent.rank == crate::fleet::Rank::Crew {
            return false;
        }
        let Some(key) = route(roster, channel) else {
            return false;
        };
        if key.ship != agent.ship_id {
            return false;
        }
        self.item(&key)
            .filter(|s| coverage(!self.failed_reads.contains(&key.fleet), s) == Coverage::Current)
            .and_then(|s| s.current.as_ref())
            .and_then(|b| b.updated_at.parse::<chrono::DateTime<chrono::Utc>>().ok())
            .is_some_and(|updated| sent < updated)
    }

    pub(super) fn represents_decision(&self, fleet: &str, reference: &str) -> bool {
        self.decisions
            .get(fleet)
            .is_some_and(|known| known.contains(reference))
    }

    fn expire(&mut self, now: Instant) -> bool {
        let original = self.items.len();
        self.drop_expired(now);
        self.items.len() != original
    }

    fn drop_expired(&mut self, now: Instant) {
        self.confirmed
            .retain(|_, at| now.saturating_duration_since(*at) < MAX_OFFLINE);
        self.items
            .retain(|fleet, _| self.confirmed.contains_key(fleet));
        self.decisions
            .retain(|fleet, _| self.confirmed.contains_key(fleet));
    }

    fn rebind(&mut self, new: Option<Scope>) {
        let Some((old, next)) = self
            .scope
            .as_ref()
            .zip(new.as_ref())
            .filter(|(old, next)| old.account == next.account && old.actor == next.actor)
        else {
            *self = Feed {
                scope: new,
                ..Feed::default()
            };
            return;
        };
        if old.selection != next.selection || old.fleets != next.fleets {
            self.items.clear();
            self.failed_reads.clear();
            self.confirmed.clear();
            self.decisions.clear();
        }
        self.reconnected.clear();
        self.scope = new;
        self.fetch = None;
        self.checked = None;
    }

    fn follows(&self, hub: &Hub, cx: &App) -> bool {
        self.scope
            .as_ref()
            .is_some_and(|s| s.revision == hub.initiatives.catalog.read(cx).revision())
            && self.valid(hub, cx)
            && !self.refresh_due(Instant::now())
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
            .find(|item| item.enabled && item.ship_id == key.ship)
    }

    pub(crate) fn actions(&self) -> Vec<(&str, &Action)> {
        let mut found = HashSet::new();
        let mut result: Vec<_> = self
            .items
            .iter()
            .flat_map(|(fleet, statuses)| {
                statuses
                    .iter()
                    .filter(|s| s.enabled)
                    .flat_map(|s| &s.actions)
                    .map(move |a| (fleet.as_str(), a))
            })
            .collect();
        result.sort_by(|(_, a), (_, b)| order(a, b));
        result.retain(|(f, a)| found.insert((*f, a.id.as_str())));
        result
    }

    pub(crate) fn unread(&self, fleet: &str, a: &Action) -> bool {
        !self.seen.contains(&alert(fleet, a))
    }

    pub(crate) fn read(&mut self, fleet: &str, a: &Action) {
        self.seen.insert(alert(fleet, a));
    }

    pub(crate) fn read_all(&mut self) {
        self.seen = self
            .actions()
            .into_iter()
            .map(|(f, a)| alert(f, a))
            .collect();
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
        if self.briefings.checked.is_some()
            || (!self.is_running() && self.briefings.fetch.is_none())
        {
            return false;
        }
        let Target::Channel(name) = &buffer.target else {
            return false;
        };
        let Some(place) = route(&self.roster(&buffer.network, cx), name) else {
            return false;
        };
        !self.briefings.items.contains_key(&place.fleet)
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
        coverage(
            self.channel_connected(buffer) && !self.briefings.failed_reads.contains(&key.fleet),
            status,
        )
    }

    pub(crate) fn quiet(&self, buffer: &BufferKey, cx: &App) -> bool {
        if !self.channel_connected(buffer) {
            return false;
        }
        let Target::Channel(name) = &buffer.target else {
            return false;
        };
        let roster = self.roster(&buffer.network, cx);
        if matches!(roster.channel(name), Some(ChannelKind::Command)) {
            return self.briefings.valid(self, cx)
                && roster.fleets().iter().any(|f| {
                    f.holds(name)
                        && self
                            .briefings
                            .items
                            .get(&f.id)
                            .is_some_and(|v| v.iter().any(|s| self.briefings.covered(&f.id, s)))
                });
        }
        self.briefing(buffer, cx)
            .is_some_and(|(key, s)| self.channel_coverage(buffer, &key, s).verified())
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
