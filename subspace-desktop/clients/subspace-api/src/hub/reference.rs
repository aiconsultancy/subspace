use super::{
    Hub, IrcSnapshot, ReadPriority, ReferenceCard, ResolvedReference, Shared, State, lock,
    worker::{Job, Task},
};
use crate::reference_cards::MAX_REFERENCES;
use crate::resolution_cache::{
    ResolutionCache, ResolutionLookup, ResolutionOutcome, ResolutionRead,
};
use std::time::Instant;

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
    /// Reads what `identifiers` show, unless it is held.
    pub fn resolve_references(&self, identifiers: &[&str], profile_id: &str) {
        self.read_references(
            identifiers,
            profile_id,
            |references, identifier| match references.request(identifier, Instant::now()) {
                ResolutionLookup::Start(read) => Some(read),
                _ => None,
            },
        );
    }
    /// Reads `identifiers` again because they changed, such as after a write
    /// from Channels: the card held now stays until the new read replaces
    /// it, and the reference version moves when it lands.
    pub fn refresh_references(&self, identifiers: &[&str], profile_id: &str) {
        self.read_references(identifiers, profile_id, |references, identifier| {
            Some(references.refresh(identifier, Instant::now()))
        });
    }

    /// The reader waits for the state, so that one call answers all of them.
    fn read_references(
        &self,
        identifiers: &[&str],
        profile_id: &str,
        start: fn(&mut ResolutionCache<ReferenceCard>, &str) -> Option<ResolutionRead>,
    ) {
        let mut state = lock(&self.0.state);
        if profile_id != crate::PROFILE_ID || !state.references_live() {
            return;
        }
        for identifier in identifiers {
            if let Some(read) = start(&mut state.references, identifier) {
                state.reference_errors.remove(identifier);
                self.0
                    .enqueue(&mut state, Task::Reference(read), ReadPriority::Reference);
            }
        }
    }
}

/// Reads `job` and, from a server with cards, all other references that wait.
pub(super) fn resolve(shared: &Shared, job: Job) {
    let cards = lock(&shared.state)
        .snapshot
        .me
        .as_ref()
        .is_some_and(|me| shared.client.serves_reference_cards(me));
    let generation = job.generation;
    let waiting = shared
        .queue
        .references(if cards { MAX_REFERENCES - 1 } else { 0 });
    let reads: Vec<_> = std::iter::once(job)
        .chain(waiting)
        .filter_map(|job| still_wanted(shared, job))
        .collect();
    if reads.is_empty() {
        return;
    }
    let identifiers: Vec<_> = reads.iter().map(ResolutionRead::identifier).collect();
    let answers = if cards {
        shared.client.issue_cards(&identifiers)
    } else {
        vec![None]
    };
    for (read, answer) in reads.into_iter().zip(answers) {
        let result = match answer {
            Some(card) => card.map(ReferenceCard::from_card),
            None => {
                let detail = shared.client.issue(read.identifier());
                detail.map(ReferenceCard::from_detail)
            }
        };
        let mut state = lock(&shared.state);
        if !state.current(generation) {
            return;
        }
        finish(&mut state, read, result);
        state.changed();
    }
}

fn finish(state: &mut State, read: ResolutionRead, result: Result<ReferenceCard, crate::Error>) {
    if !state.references.is_pending(&read) {
        return;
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

/// The read of `job`, if it is still the read wanted in the current
/// generation: a job superseded while it queued makes no request.
fn still_wanted(shared: &Shared, job: Job) -> Option<ResolutionRead> {
    let Task::Reference(read) = job.task else {
        return None;
    };
    let state = lock(&shared.state);
    (state.current(job.generation) && state.references.is_pending(&read)).then_some(read)
}
