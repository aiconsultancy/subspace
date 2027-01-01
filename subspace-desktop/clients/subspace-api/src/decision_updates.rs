//! Live hints for one project's decisions, for a Space that shows a
//! decision. The API's update stream is followed on a background thread and
//! opened again after a drop, with backoff, until the follower is dropped.
//! A hint only says what changed: the decision and its comments are read
//! again through the REST API.

use std::collections::BTreeSet;

use crate::live::{News, Record, Updates, follow_updates};
use crate::{Backend, Client};

pub use crate::live::{DecisionAction, DecisionChanged};

/// What the follower reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecisionUpdate {
    /// A decision in the project changed.
    Changed(DecisionChanged),
    /// The stream is open again after a drop: hints sent meanwhile were
    /// missed, so what is shown should be read again.
    Resumed,
}

/// The hints of one project's decisions while it lives. Dropping it stops
/// the stream.
pub type DecisionUpdates = Updates<DecisionUpdate>;

// qual:allow(coupling, oi) reason: "Following a project's decisions checks the client's backend and live switch, then hands a clone to the stream's thread."
impl Client {
    /// Follows the decisions of `project`, by key or ID. None when this
    /// client has no update stream: another backend, or live updates off.
    pub fn follow_decisions(&self, project: &str) -> Option<DecisionUpdates> {
        if !self.live || self.backend != Backend::Subspace {
            return None;
        }
        let projects = BTreeSet::from([project.to_owned()]);
        follow_updates(self, projects, decision_update)
    }
}

fn decision_update(news: News) -> Option<DecisionUpdate> {
    match news {
        // What may no longer be read should not stay on screen.
        News::Open { again: true, .. } | News::Hint(Record::AccessChanged) => {
            Some(DecisionUpdate::Resumed)
        }
        News::Hint(Record::DecisionChanged(hint)) => Some(DecisionUpdate::Changed(hint)),
        _ => None,
    }
}
