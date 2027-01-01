use super::{
    Hub, IrcSnapshot, ReadPriority, ReferenceCard, ResolvedReference, ScopeGeneration, Shared,
    State, lock,
    worker::{Job, Task},
};
use crate::reference_cards::{MAX_REFERENCES, answer};
use crate::resolution_cache::{ResolutionLookup, ResolutionOutcome, ResolutionRead};
use std::{sync::MutexGuard, time::Instant};

impl Hub {
    // qual:allow(dry, boilerplate) reason: "The independent contract projection owns its minimal reference data and safe errors."
    pub fn irc_snapshot(&self) -> IrcSnapshot {
        let state = lock(&self.0.state);
        let live = state.references_live();
        let mut cards: Vec<_> = if live {
            state
                .references
                .cards(Instant::now())
                .map(|(id, card)| ResolvedReference::new(id, card))
                .collect()
        } else {
            vec![]
        };
        cards.sort_by(|left, right| left.identifier().cmp(right.identifier()));
        IrcSnapshot {
            version: state.snapshot.version,
            profile_id: state.snapshot.profile_id.clone(),
            profile_name: state.snapshot.profile_name.clone(),
            api_origin: state.api_origin.clone(),
            project_keys: if live {
                state
                    .snapshot
                    .projects
                    .iter()
                    .map(|project| project.key.clone())
                    .collect()
            } else {
                vec![]
            },
            cards,
            errors: state.reference_errors.entries().clone(),
            account_error: match &state.snapshot.status {
                super::HubStatus::Error(
                    error @ (super::ReadError::SignInNeeded | super::ReadError::Forbidden),
                ) => Some(error.clone()),
                _ => None,
            },
        }
    }
    pub fn reference_version(&self) -> u64 {
        let mut state = lock(&self.0.state);
        state.reference_version(Instant::now())
    }
    /// Reads what the labels of `identifiers` show, unless it is held. The
    /// reader waits for the last of them, so that one call answers all.
    pub fn resolve_references(&self, identifiers: &[&str], profile_id: &str) {
        let Some(mut state) = self.referring(profile_id) else {
            return;
        };
        for identifier in identifiers {
            let lookup = state.references.request(identifier, Instant::now());
            if let ResolutionLookup::Start(read) = lookup {
                self.read_reference(&mut state, read);
            }
        }
    }
    /// Reads the facts of `identifier` that its label does not show, unless
    /// they are held.
    pub fn resolve_reference_in_full(&self, identifier: &str, profile_id: &str) {
        let Some(mut state) = self.referring(profile_id) else {
            return;
        };
        let now = Instant::now();
        let held = state.references.peek(identifier, now);
        if held.is_some_and(|card| card.is_none_or(|card| !card.partial())) {
            return;
        }
        if let Some(read) = state.references.request_in_full(identifier, now) {
            self.read_reference(&mut state, read);
        }
    }
    /// Reads `identifiers` again because they changed, such as after a write
    /// from Channels: the card held now stays until the new read replaces
    /// it, and the reference version moves when it lands.
    pub fn refresh_references(&self, identifiers: &[&str], profile_id: &str) {
        let Some(mut state) = self.referring(profile_id) else {
            return;
        };
        for identifier in identifiers {
            let read = state.references.refresh(identifier, Instant::now());
            self.read_reference(&mut state, read);
        }
    }

    /// The state, while it resolves references of `profile_id`.
    fn referring(&self, profile_id: &str) -> Option<MutexGuard<'_, State>> {
        let state = lock(&self.0.state);
        (profile_id == crate::PROFILE_ID && state.references_live()).then_some(state)
    }

    fn read_reference(&self, state: &mut State, read: ResolutionRead) {
        state.reference_errors.remove(read.identifier());
        let (task, priority) = if read.in_full() {
            (Task::ReferenceInFull(read), ReadPriority::Visible)
        } else {
            (Task::Reference(read), ReadPriority::Reference)
        };
        self.0.enqueue(state, task, priority);
    }
}

type Answer = (ResolutionRead, Result<ReferenceCard, crate::Error>);

/// Reads what the labels of the waiting references show. A server without
/// cards is asked for one whole record at a time.
pub(super) fn resolve(shared: &Shared, job: Job) {
    let cards = lock(&shared.state)
        .snapshot
        .me
        .as_ref()
        .is_some_and(|me| shared.client.serves_reference_cards(me));
    if !cards {
        return read_in_full(shared, job);
    }
    let generation = job.generation;
    let waiting = shared.queue.references(MAX_REFERENCES - 1);
    let reads: Vec<_> = std::iter::once(job)
        .chain(waiting)
        .filter_map(|job| wanted(shared, job))
        .collect();
    if reads.is_empty() {
        return;
    }
    let identifiers: Vec<_> = reads.iter().map(ResolutionRead::identifier).collect();
    let cards = shared.client.issue_cards(&identifiers);
    let answer = |read: ResolutionRead| match answer(&cards, read.identifier()) {
        Some(card) => (read, card.map(ReferenceCard::from_card)),
        None => whole(shared, read),
    };
    let answers = reads.into_iter().map(answer).collect();
    finish(shared, generation, answers);
}

pub(super) fn read_in_full(shared: &Shared, job: Job) {
    let generation = job.generation;
    if let Some(read) = wanted(shared, job) {
        finish(shared, generation, vec![whole(shared, read)]);
    }
}

fn whole(shared: &Shared, read: ResolutionRead) -> Answer {
    let detail = shared.client.issue(read.identifier());
    (read, detail.map(ReferenceCard::from_detail))
}

fn finish(shared: &Shared, generation: ScopeGeneration, answers: Vec<Answer>) {
    let mut state = lock(&shared.state);
    if !state.current(generation) {
        return;
    }
    for (read, result) in answers {
        if !state.references.is_pending(&read) {
            continue;
        }
        let outcome = match result {
            Ok(card) => ResolutionOutcome::Available(card),
            Err(crate::Error::NotFound) => ResolutionOutcome::Unavailable,
            Err(error) => {
                let denied = matches!(error, crate::Error::SignInNeeded | crate::Error::Forbidden);
                state
                    .reference_errors
                    .insert(read.identifier(), error.into());
                if denied {
                    ResolutionOutcome::Denied
                } else {
                    ResolutionOutcome::Error
                }
            }
        };
        state.references.finish(read, outcome, Instant::now());
    }
    state.changed();
}

/// The read of `job`, if it is still the read wanted in the current
/// generation: a job superseded while it queued makes no request.
fn wanted(shared: &Shared, job: Job) -> Option<ResolutionRead> {
    let (Task::Reference(read) | Task::ReferenceInFull(read)) = job.task else {
        return None;
    };
    let state = lock(&shared.state);
    (state.current(job.generation) && state.references.is_pending(&read)).then_some(read)
}
