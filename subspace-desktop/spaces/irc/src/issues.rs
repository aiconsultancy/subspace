//! Issue references through the `issues` contract. IRC never names the board
//! that answers it: the hub asks for the scope when it starts and after each
//! `changed`, the transcript recognises references with that scope, and the
//! hub asks for summaries of the references on screen, the distinct ones a
//! frame shows in one request of at most 50. That reads what a label shows;
//! the one a person looks at is asked for in full. With no answering board, both
//! requests are unavailable, nothing is recognised and links stay links.
//! Scope and summaries live in memory only, never in IRC's store or search.

mod follow;
mod tile;
pub(crate) mod tooltip;

use std::collections::HashMap;

use subspace_client_fleet::navigation::{OpenCrewDiff, OpenSessionFlowThread};
use subspace_framework::contracts::decisions::OpenDecision;
use subspace_framework::contracts::github;
use subspace_framework::contracts::issues::{
    Changed, CurrentScope, IssueScope, IssueSummary, MAX_RESOLVE, Refresh, Resolution,
    ResolutionState, Resolve,
};
use subspace_framework::dashboard::contracts::{BoardContracts, ContractError, Declaration};

use crate::markup::IssueKeys;

pub(crate) use follow::{attach, open, open_document, refresh, want, want_in_full};
pub(crate) use tile::relative;
pub(crate) use tooltip::tooltip;

/// IRC's part in the `issues` contract, then in the `github` contract for
/// pull request references, declared at registration.
pub(crate) const CONTRACTS: BoardContracts = BoardContracts::new(&[
    Declaration::subscribes::<Changed>(),
    Declaration::requests::<CurrentScope>(),
    Declaration::requests::<Resolve>(),
    Declaration::requests::<Refresh>(),
    Declaration::subscribes::<github::Changed>(),
    Declaration::subscribes::<github::AccessChanged>(),
    Declaration::requests::<github::ResolvePullRequests>(),
    Declaration::requests::<github::OpenPullRequest>(),
    Declaration::requests::<OpenDecision>(),
    Declaration::requests::<OpenCrewDiff>(),
    Declaration::requests::<OpenSessionFlowThread>(),
]);

/// One identifier's last answer and the round it was given in.
struct Answer {
    state: ResolutionState,
    round: u64,
}

/// The scope references are recognised in and what the answering board said
/// about the ones shown.
#[derive(Default)]
pub(crate) struct IssueReferences {
    scope: Option<IssueScope>,
    keys: IssueKeys,
    answers: HashMap<String, Answer>,
    /// Shown identifiers to ask about, in the order they were shown.
    wanted: Vec<String>,
    /// Identifiers to ask about in full.
    wanted_in_full: Vec<String>,
    /// Whether a request for either is already deferred.
    scheduled: bool,
    /// Counts `changed` events; an answer from an earlier round is asked again.
    round: u64,
    recognition_revision: u64,
}

impl IssueReferences {
    pub fn recognition_revision(&self) -> u64 {
        self.recognition_revision
    }

    /// The keys the transcript recognises references with.
    pub fn keys(&self) -> &IssueKeys {
        &self.keys
    }

    pub fn scope(&self) -> Option<&IssueScope> {
        self.scope.as_ref()
    }

    /// The answering board's profile name, for tooltips.
    pub fn profile_name(&self) -> Option<&str> {
        self.scope.as_ref().map(|scope| scope.profile_name.as_str())
    }

    /// What was last said about `identifier`; `None` before any answer.
    pub fn state(&self, identifier: &str) -> Option<&ResolutionState> {
        self.answers.get(identifier).map(|answer| &answer.state)
    }

    /// Whether `identifier` resolved as unavailable, which shows it muted.
    pub fn is_unavailable(&self, identifier: &str) -> bool {
        matches!(self.state(identifier), Some(ResolutionState::Unavailable))
    }

    /// Follows the answer to `current-scope`. Another profile, API origin
    /// or set of project keys forgets every answer. True when anything changed.
    pub fn set_scope(&mut self, scope: Option<IssueScope>) -> bool {
        if scope == self.scope {
            return false;
        }
        self.recognition_revision = self.recognition_revision.wrapping_add(1);
        self.keys = scope.as_ref().map(IssueKeys::new).unwrap_or_default();
        self.scope = scope;
        self.answers.clear();
        self.wanted.clear();
        self.wanted_in_full.clear();
        true
    }

    /// After `changed`: every answer stays shown until it is asked again.
    pub fn start_round(&mut self) {
        self.round += 1;
    }

    /// Notes the identifiers a row shows. Those not yet asked this round are
    /// wanted; true when a request has to be scheduled for them.
    pub fn want(&mut self, identifiers: impl IntoIterator<Item = String>) -> bool {
        if self.scope.is_none() {
            return false;
        }
        for identifier in identifiers {
            let current = self
                .answers
                .get(&identifier)
                .is_some_and(|answer| answer.round == self.round);
            if !current && !self.wanted.contains(&identifier) {
                self.wanted.push(identifier);
            }
        }
        !self.wanted.is_empty() && self.schedule()
    }

    /// Notes an identifier that a person looks at, whatever is held of it:
    /// the answering board knows whether anything is left to read. True when
    /// a request has to be scheduled for it.
    pub fn want_in_full(&mut self, identifier: String) -> bool {
        if self.scope.is_none() {
            return false;
        }
        if !self.wanted_in_full.contains(&identifier) {
            self.wanted_in_full.push(identifier);
        }
        self.schedule()
    }

    fn schedule(&mut self) -> bool {
        !std::mem::replace(&mut self.scheduled, true)
    }

    /// The wanted identifiers as requests of at most [`MAX_RESOLVE`] each.
    pub fn take_requests(&mut self) -> Vec<Resolve> {
        self.scheduled = false;
        let in_full = std::mem::take(&mut self.wanted_in_full);
        let mut wanted = std::mem::take(&mut self.wanted);
        wanted.retain(|identifier| !in_full.contains(identifier));
        let Some(scope) = &self.scope else {
            return Vec::new();
        };
        let request = |chunk: &[String]| Resolve::new(&scope.profile_id, chunk.iter().cloned());
        let labels = wanted.chunks(MAX_RESOLVE).map(request);
        let in_full = in_full.chunks(MAX_RESOLVE).map(request);
        labels.chain(in_full.map(Resolve::in_full)).collect()
    }

    /// Records `answers` in this round. True when what a row shows changed.
    pub fn record(&mut self, answers: Vec<Resolution>) -> bool {
        let mut changed = false;
        for resolution in answers {
            let answer = self
                .answers
                .entry(resolution.identifier)
                .or_insert_with(|| {
                    changed = true;
                    Answer {
                        state: resolution.state.clone(),
                        round: self.round,
                    }
                });
            answer.round = self.round;
            let transient = matches!(
                resolution.state,
                ResolutionState::Pending | ResolutionState::Failed
            );
            let settled = matches!(
                answer.state,
                ResolutionState::Available(_) | ResolutionState::Unavailable
            );
            let covered = covers(&answer.state, &resolution.state);
            if answer.state != resolution.state && !(transient && settled) && !covered {
                answer.state = resolution.state;
                changed = true;
            }
        }
        changed
    }

    /// Asks `ask` for every wanted identifier and records the answers. A
    /// refusal means no board answers any more: nothing is recognised until
    /// the next `changed`. True when what a row shows changed.
    pub fn resolve_wanted(
        &mut self,
        mut ask: impl FnMut(&Resolve) -> Result<Vec<Resolution>, ContractError>,
    ) -> bool {
        let mut changed = false;
        for request in self.take_requests() {
            match ask(&request) {
                Ok(answers) => changed |= self.record(answers),
                Err(_) => return self.set_scope(None) || changed,
            }
        }
        changed
    }
}

/// Whether `held` has every fact of an issue and the label in `answer` is
/// still its own, so that a hover card keeps what it shows.
fn covers(held: &ResolutionState, answer: &ResolutionState) -> bool {
    let (ResolutionState::Available(held), ResolutionState::Available(answer)) = (held, answer)
    else {
        return false;
    };
    let label = |issue: &IssueSummary| {
        let markers = (issue.tracker, issue.archived);
        let text = [&issue.title, &issue.url, &issue.state.name].map(String::clone);
        let optional = [&issue.summary, &issue.assignee].map(Option::clone);
        (text, optional, issue.state.kind, markers)
    };
    answer.partial && !held.partial && label(held) == label(answer)
}

#[cfg(test)]
mod tests;
