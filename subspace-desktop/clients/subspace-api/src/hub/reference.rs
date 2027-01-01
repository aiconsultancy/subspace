use super::{
    Hub, IrcSnapshot, ReadPriority, ReferenceCard, ResolvedReference, ScopeGeneration, Shared,
    lock,
    worker::{Job, Task},
};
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

    /// Queues what `start` lets begin as one job, which one call answers.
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
        let started = identifiers.iter();
        let started = started.filter_map(|identifier| start(&mut state.references, identifier));
        let reads: Vec<_> = started.collect();
        if reads.is_empty() {
            return;
        }
        for read in &reads {
            state.reference_errors.remove(read.identifier());
        }
        self.0
            .enqueue(&mut state, Task::References(reads), ReadPriority::Reference);
    }
}

/// Asks for the cards of `job`, and reads each record of which there is none.
pub(super) fn resolve(shared: &Shared, job: Job) {
    let generation = job.generation;
    let Task::References(mut reads) = job.task else {
        return;
    };
    reads.retain(|read| still_wanted(shared, generation, read));
    if reads.is_empty() {
        return;
    }
    let identifiers: Vec<_> = reads.iter().map(ResolutionRead::identifier).collect();
    let answers = shared.client.issue_cards(&identifiers);
    let (mut cards, mut unanswered) = (Vec::new(), Vec::new());
    for (read, answer) in reads.into_iter().zip(answers) {
        match answer {
            Some(card) => cards.push((read, card.map(ReferenceCard::from_card))),
            None => unanswered.push(read),
        }
    }
    finish(shared, generation, cards);
    for read in unanswered {
        if still_wanted(shared, generation, &read) {
            let detail = shared.client.issue(read.identifier());
            let card = detail.map(ReferenceCard::from_detail);
            finish(shared, generation, vec![(read, card)]);
        }
    }
}

type Resolved = (ResolutionRead, Result<ReferenceCard, crate::Error>);

fn finish(shared: &Shared, generation: ScopeGeneration, resolved: Vec<Resolved>) {
    let mut state = lock(&shared.state);
    if !state.current(generation) {
        return;
    }
    for (read, result) in resolved {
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
        state.reference_revision += 1;
    }
    state.changed();
}

/// Whether `read` is still the read wanted in the current generation: one
/// superseded meanwhile makes no request.
fn still_wanted(shared: &Shared, generation: ScopeGeneration, read: &ResolutionRead) -> bool {
    let state = lock(&shared.state);
    state.current(generation) && state.references.is_pending(read)
}
