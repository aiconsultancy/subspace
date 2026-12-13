//! Coalesce roster changes without replacing full detail with the bounded feed.

use std::borrow::Cow;
use std::time::Duration;

use subspace_client_fleet::model::CrewMember;
use subspace_client_fleet::{CrewDetail, Error, crew_detail_json_limit};
use subspace_framework::dashboard::avatar::FleetUniverse;

mod overlay;
mod preview;
mod retry;
mod roster;
use overlay::overlay_facts;
pub(super) use preview::{Field, PartialFields, TaskPreviews};
use retry::ReadWait;
pub(super) use roster::Roster;
use roster::current_in;

type Shown<'a> = (
    Option<Cow<'a, CrewMember>>,
    Option<String>,
    TaskPreviews<'a>,
);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct CrewRead {
    generation: u64,
    pub contexts: usize,
    pub partial: bool,
}

pub(super) struct DetailState {
    pub roster: Roster,
    connection: u64,
    generation: u64,
    visible: bool,
    // Demand not yet covered by the active read, independent of its result.
    pending: bool,
    wait: Option<ReadWait>,
    flight: Option<(CrewRead, Box<CrewMember>)>,
    detail: Option<HeldDetail>,
    error: Option<Error>,
    retries: u32,
}

impl DetailState {
    pub fn new(roster: Roster, connection: u64) -> Self {
        Self {
            roster,
            connection,
            generation: 0,
            visible: true,
            pending: true,
            wait: None,
            flight: None,
            detail: None,
            error: None,
            retries: 0,
        }
    }

    pub fn update(&mut self, roster: Roster, connection: u64) -> bool {
        let connection_changed = self.connection_changed(connection);
        if !connection_changed && self.roster == roster {
            return false;
        }
        let member_changed =
            connection_changed || (!roster.is_omitted() && !self.roster.same_member(&roster));
        // The old request cannot answer for a new assignment. A held reply
        // can already contain it, so reconcile that reply against the feed.
        let admission_changed = member_changed || !self.roster.same_assignment(&roster);
        if member_changed {
            self.detail = None;
        }
        if connection_changed {
            self.flight = None;
            self.error = None;
            self.wait = None;
        }
        self.update_demand(&roster, admission_changed);
        self.connection = connection;
        self.roster = roster;
        true
    }

    fn update_demand(&mut self, roster: &Roster, admission_changed: bool) {
        if admission_changed {
            self.generation = self.generation.wrapping_add(1);
        }
        if roster.is_omitted() || self.roster.member_returned(roster) {
            self.probe();
        } else if admission_changed {
            self.rearm();
        } else if self.refresh_due(roster) {
            self.queue();
        }
    }

    fn refresh_due(&self, roster: &Roster) -> bool {
        let became_partial = !self.roster.is_partial() && roster.is_partial();
        let size_retry_due = self.error == Some(Error::CrewDetailOverRosterLimit)
            && (became_partial
                || crew_detail_json_limit(roster.context_count())
                    > crew_detail_json_limit(self.roster.context_count()));
        size_retry_due
            || self.roster.needs_read(
                roster,
                self.detail.as_ref().map(|detail| &detail.fetched.member),
            )
    }

    pub fn connection_changed(&self, connection: u64) -> bool {
        self.connection != connection
    }

    pub fn rearm(&mut self) {
        self.retries = 0;
        self.queue();
    }

    /// Showing the detail, Reload, reconnect or a returning member can
    /// supersede an older read. Ordinary roster updates do not poll a 404.
    pub fn probe(&mut self) {
        self.retries = 0;
        self.flight = None;
        self.pending = true;
        self.wait = None;
    }

    /// Reports a transition so the owner can let go of obsolete work.
    pub fn set_visible(&mut self, visible: bool) -> bool {
        if self.visible == visible {
            return false;
        }
        self.visible = visible;
        if visible {
            self.probe();
        } else {
            self.flight = None;
            self.wait = None;
        }
        true
    }

    pub fn queue(&mut self) {
        if self.error != Some(Error::NotFound) {
            self.pending = true;
        }
    }

    pub fn can_retry(&self) -> bool {
        (!self.pending || self.wait.is_some())
            && self.flight.is_none()
            && self.error.is_some_and(|err| err != Error::NotFound)
    }

    pub fn retry_delay(&self) -> Option<Duration> {
        self.wait.map(ReadWait::delay)
    }

    pub fn retry_elapsed(&mut self) {
        if matches!(self.wait.take(), Some(ReadWait::Retry(_))) {
            self.retries += 1;
            self.queue();
        }
    }

    pub fn begin(&mut self) -> Option<CrewRead> {
        if !self.visible || self.flight.is_some() || !self.pending || self.wait.is_some() {
            return None;
        }
        let member = match self.roster.member() {
            Some(member) => member.clone(),
            None if self.roster.is_omitted() => CrewMember::default(),
            None => return None,
        };
        self.pending = false;
        self.generation = self.generation.wrapping_add(1);
        let read = CrewRead {
            generation: self.generation,
            contexts: member.contexts.len(),
            partial: self.roster.is_partial(),
        };
        self.flight = Some((read, Box::new(member)));
        Some(read)
    }

    pub fn finish_read(&mut self, read: CrewRead, result: Result<FetchedMember, Error>) {
        let Some((_, roster)) = self.flight.take_if(|(active, _)| *active == read) else {
            return;
        };
        if read.generation != self.generation {
            // An assignment change leaves the same route in flight. A probe
            // or connection change would already have cleared that flight.
            if let Err(Error::Busy(Some(seconds))) = result {
                self.wait = Some(ReadWait::Hold(Duration::from_secs(seconds)));
            }
            return;
        }
        // Cap growth can be new demand, unless the successful read already
        // used that much room (the client may have fallen back to its maximum).
        let used_limit = result
            .as_ref()
            .ok()
            .and_then(|fetched| fetched.json_limit)
            .unwrap_or_else(|| crew_detail_json_limit(read.contexts));
        self.pending |= !matches!(result, Err(Error::CrewDetailTooLarge))
            && crew_detail_json_limit(self.roster.context_count()) > used_limit;
        // The feed may reveal that the small cap was only a lower bound.
        self.pending |= matches!(result, Err(Error::CrewDetailOverRosterLimit))
            && !read.partial
            && self.roster.is_partial();
        match result {
            Ok(fetched) => {
                self.detail = Some(HeldDetail { fetched, roster });
                self.error = None;
                self.retries = 0;
            }
            Err(Error::NotFound) => {
                self.detail = None;
                self.pending = false;
                self.error = Some(Error::NotFound);
            }
            Err(error) => {
                if error == Error::CrewDetailTooLarge {
                    self.detail = None;
                }
                self.error = Some(error);
                let can_read = self.roster.member().is_some() || self.roster.is_omitted();
                self.wait = ReadWait::after(error, self.retries, can_read);
            }
        }
    }

    #[cfg(test)]
    pub fn finish(&mut self, read: CrewRead, result: Result<CrewMember, Error>) {
        self.finish_with_limit(read, result, crew_detail_json_limit(read.contexts));
    }

    #[cfg(test)]
    pub(super) fn is_visible(&self) -> bool {
        self.visible
    }

    #[cfg(test)]
    pub fn finish_with_limit(
        &mut self,
        read: CrewRead,
        result: Result<CrewMember, Error>,
        json_limit: u64,
    ) {
        // State fixtures pre-dating the wire marker model a confirmed reply.
        self.finish_read(
            read,
            result.map(|member| FetchedMember {
                member,
                full_task_text: true,
                json_limit: Some(json_limit),
            }),
        );
    }

    /// The member to show, any note about it in `universe`'s words, and
    /// its task previews.
    pub fn shown(&self, ship_available: bool, universe: FleetUniverse) -> Shown<'_> {
        let roster = if ship_available {
            &self.roster
        } else {
            &Roster::Unavailable
        };
        match roster {
            Roster::Present(member) | Roster::Partial(member) => {
                let (shown, previews) = self.detail.as_ref().map_or_else(
                    || {
                        (
                            Cow::Borrowed(member.as_ref()),
                            TaskPreviews::from_roster(member),
                        )
                    },
                    |detail| detail.shown(member, roster.is_partial()),
                );
                (Some(shown), self.note(universe), previews)
            }
            Roster::Gone => (
                None,
                Some(format!(
                    "This member is no longer on the {}'s roster.",
                    universe.ship().one_lower
                )),
                TaskPreviews::default(),
            ),
            Roster::Omitted => (
                self.detail
                    .as_ref()
                    .map(|detail| Cow::Borrowed(&detail.fetched.member)),
                Some(format!(
                    "The {}'s partial roster does not list this {}.",
                    universe.ship().one_lower,
                    universe.crew().one_lower
                )),
                TaskPreviews::default(),
            ),
            Roster::Unavailable => (
                None,
                Some(format!(
                    "The {}'s current roster is unavailable.",
                    universe.ship().one_lower
                )),
                TaskPreviews::default(),
            ),
        }
    }

    pub fn has_fetched_detail(&self) -> bool {
        self.detail.is_some()
    }

    pub fn task_text_unconfirmed(&self) -> bool {
        self.detail
            .as_ref()
            .is_some_and(|detail| !detail.fetched.full_task_text)
    }

    fn note(&self, universe: FleetUniverse) -> Option<String> {
        let (member, ship) = (universe.crew(), universe.ship().one_lower);
        let note = match (self.error?, self.detail.is_some()) {
            (Error::NotFound, false) => format!(
                "{} detail is unavailable. Showing the {ship}'s roster data. Older Stargate gateways don't serve it.",
                member.one
            ),
            (Error::CrewDetailTooLarge, _) => format!(
                "Stargate's {} detail reply was larger than any valid reply. Showing the {ship}'s roster data.",
                member.one_lower
            ),
            (_, false) => format!(
                "Could not load {} detail. Showing the {ship}'s roster data.",
                member.one_lower
            ),
            (_, true) => format!(
                "Could not refresh {} detail. Showing the last available detail and current roster tasks.",
                member.one_lower
            ),
        };
        Some(note)
    }
}

pub(super) struct FetchedMember {
    member: CrewMember,
    full_task_text: bool,
    json_limit: Option<u64>,
}

impl From<CrewDetail> for FetchedMember {
    fn from(detail: CrewDetail) -> Self {
        let full_task_text = detail.has_full_task_text();
        let json_limit = detail.json_limit();
        Self {
            member: detail.member,
            full_task_text,
            json_limit,
        }
    }
}

struct HeldDetail {
    fetched: FetchedMember,
    // Compare the bounded feed to itself, not to the full response.
    roster: Box<CrewMember>,
}

impl HeldDetail {
    fn shown<'a>(
        &'a self,
        latest: &'a CrewMember,
        partial: bool,
    ) -> (Cow<'a, CrewMember>, TaskPreviews<'a>) {
        let mut shown = Cow::Borrowed(&self.fetched.member);
        let mut previews = TaskPreviews::default();
        if self.roster.activity != latest.activity {
            shown.to_mut().activity = latest.activity;
        }
        if self.roster.model != latest.model {
            shown.to_mut().model.clone_from(&latest.model);
        }
        let added = latest
            .contexts
            .iter()
            .filter(|ctx| current_in(&self.roster, ctx.project.as_deref()).is_none());
        for context in self.roster.contexts.iter().chain(added) {
            let key = context.project.as_deref();
            let previous = current_in(&self.roster, key);
            let next = current_in(latest, key);
            match (previous, next) {
                (previous, Some(next)) => previews.insert(
                    next.project.as_deref(),
                    overlay_facts(&mut shown, previous, next),
                ),
                (Some(_), None) if !partial => shown
                    .to_mut()
                    .contexts
                    .retain(|ctx| ctx.project.as_deref() != key),
                (_, None) => (),
            }
        }
        (shown, previews)
    }
}
