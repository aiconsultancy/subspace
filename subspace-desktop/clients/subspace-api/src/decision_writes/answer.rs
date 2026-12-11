//! Changing an accepted or rejected decision's answer: one
//! `PUT /v1/decisions/{id}/answer` with the version shown and the reason the
//! API requires, attempted once.
//!
//! A document or design approval changes only between approved and changes
//! requested, or back to proposed. No approval rule version is sent: the
//! one an answered decision shows is the rule it was first answered under,
//! not the current one, and the API checks the current approval itself.

use serde_json::{Value, json};
use ureq::http::StatusCode;

use super::{DecisionReview, DecisionWriteError};
use crate::Client;
use crate::model::{DecisionDetail, DecisionOptionNotes};

/// The API keeps reasons to this many UTF-16 units.
const REASON_LIMIT: usize = 1_000;

/// The option an approval's changes request selects.
const REQUEST_CHANGES: &str = "request-changes";

/// What the answer becomes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AnswerTarget {
    /// Accepted; on a decision with options, with this option chosen. An
    /// approval is approved with its approve option.
    Accept(Option<String>),
    Reject,
    /// An approval's changes request, with revision notes.
    RequestChanges,
    /// Back to proposed, which clears the answer and its notes.
    Reopen,
}

impl AnswerTarget {
    fn status(&self) -> &'static str {
        match self {
            Self::Accept(_) => "accepted",
            Self::Reject | Self::RequestChanges => "rejected",
            Self::Reopen => "proposed",
        }
    }
}

/// A checked change: the target, its notes and the reason, built through
/// [`AnswerChange::new`] so nothing invalid is sent.
#[derive(Clone, PartialEq, Eq)]
pub struct AnswerChange {
    target: AnswerTarget,
    /// Answer notes, or a changes request's revision notes.
    notes: Option<String>,
    reason: String,
}

impl std::fmt::Debug for AnswerChange {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AnswerChange")
            .field("target", &self.target)
            .finish_non_exhaustive()
    }
}

/// Why a change was refused before anything was sent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum AnswerChangeError {
    #[error("Give a reason for the change, in up to 1,000 characters.")]
    Reason,
    #[error("Add the notes this option needs, in up to 2,000 characters.")]
    Notes,
    #[error("Describe what needs to change, in up to 2,000 characters.")]
    RevisionNotes,
}

impl AnswerChange {
    /// `notes` follow `mode`, the chosen option's rule, or are optional
    /// without one; a changes request's notes say what needs to change and
    /// are required; a reopen sends none. The reason is trimmed and
    /// required.
    pub fn new(
        target: AnswerTarget,
        notes: &str,
        mode: Option<DecisionOptionNotes>,
        reason: &str,
    ) -> Result<Self, AnswerChangeError> {
        let reason = reason.trim();
        if reason.is_empty()
            || reason.contains('\0')
            || reason.encode_utf16().count() > REASON_LIMIT
        {
            return Err(AnswerChangeError::Reason);
        }
        let notes = match target {
            AnswerTarget::Reopen => None,
            AnswerTarget::RequestChanges => Some(
                DecisionReview::valid_revision_notes(notes)
                    .ok_or(AnswerChangeError::RevisionNotes)?
                    .to_owned(),
            ),
            _ => DecisionReview::answer_notes(notes, mode.unwrap_or(DecisionOptionNotes::Optional))
                .map_err(|_| AnswerChangeError::Notes)?
                .map(str::to_owned),
        };
        Ok(Self {
            target,
            notes,
            reason: reason.to_owned(),
        })
    }

    pub fn target(&self) -> &AnswerTarget {
        &self.target
    }

    fn body(&self, version: u32) -> Value {
        let mut body = json!({
            "version": version,
            "status": self.target.status(),
            "reason": self.reason,
        });
        let notes_field = match &self.target {
            AnswerTarget::Accept(Some(option)) => {
                body["selectedOptionId"] = json!(option);
                "answerNotes"
            }
            AnswerTarget::RequestChanges => {
                body["selectedOptionId"] = json!(REQUEST_CHANGES);
                "revisionNotes"
            }
            _ => "answerNotes",
        };
        if let Some(notes) = &self.notes {
            body[notes_field] = json!(notes);
        }
        body
    }
}

// qual:allow(coupling, oi) reason: "The answer route checks the account, encodes the change and decodes one versioned response."
impl Client {
    /// Changes the answer of decision `id` at `version`. A 409 means the
    /// decision changed or can no longer be changed; nothing is retried.
    pub fn change_decision_answer(
        &self,
        id: &str,
        version: u32,
        change: &AnswerChange,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        if self.account_changed() {
            return Err(DecisionWriteError::SignIn);
        }
        self.write_decision(
            &["decisions", id, "answer"],
            &change.body(version),
            StatusCode::OK,
        )
    }
}
