//! Live hints for the decisions of some projects, for a Space that shows a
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
    /// The stream is open for the first time. What was read before may have
    /// changed since.
    Opened,
    /// A decision in a project changed.
    Changed(DecisionChanged),
    /// What the person may see changed.
    AccessChanged,
    /// The stream dropped, and nothing is told until it is open again.
    Lost,
    /// The stream is open again after a drop: hints sent meanwhile were
    /// missed, so what is shown should be read again.
    Resumed,
}

/// The hints of some projects' decisions while it lives. Dropping it stops
/// the stream.
pub type DecisionUpdates = Updates<DecisionUpdate>;

// qual:allow(coupling, oi) reason: "Following a project's decisions checks the client's backend and live switch, then hands a clone to the stream's thread."
impl Client {
    /// Follows the decisions of `projects`, by key or ID. None when this
    /// client has no update stream: another backend, or live updates off. The
    /// stream ends when one of them cannot be read.
    pub fn follow_decisions(&self, projects: BTreeSet<String>) -> Option<DecisionUpdates> {
        if !self.live || self.backend != Backend::Subspace {
            return None;
        }
        follow_updates(self, projects, decision_update)
    }
}

fn decision_update(news: News) -> Option<DecisionUpdate> {
    match news {
        News::Open { resumed: true, .. } => Some(DecisionUpdate::Resumed),
        News::Open { .. } => Some(DecisionUpdate::Opened),
        News::Hint(Record::DecisionChanged(hint)) => Some(DecisionUpdate::Changed(hint)),
        News::Hint(Record::AccessChanged) => Some(DecisionUpdate::AccessChanged),
        News::Hint(_) => None,
        News::Lost => Some(DecisionUpdate::Lost),
    }
}
