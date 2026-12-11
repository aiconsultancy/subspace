//! What people said about a decision after it was recorded: the history of
//! its changed answers and its comments.
use serde::Deserialize;

use super::{DecisionMember, DecisionStatus};
use crate::model::MentionStatus;

/// One change to an answered decision, newest first on the detail.
#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionAnswerChange {
    pub id: String,
    pub from: DecisionAnswer,
    pub to: DecisionAnswer,
    pub reason: String,
    pub changed_by: DecisionMember,
    pub changed_at: String,
}

/// An answer as it stood before or after a change. A reopened decision's
/// answer is `proposed`, with no option and no notes.
#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionAnswer {
    pub status: DecisionStatus,
    #[serde(default)]
    pub selected_option_id: Option<String>,
    #[serde(default)]
    pub option_label: Option<String>,
    /// Hidden, as none, from callers who may not read the decision's notes.
    #[serde(default)]
    pub answer_notes: Option<String>,
}

/// A comment on a decision. A root comment has no parent and counts its
/// replies; a reply names its root.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionComment {
    pub id: String,
    #[serde(default)]
    pub decision_id: Option<String>,
    #[serde(default)]
    pub parent_comment_id: Option<String>,
    /// Empty once the comment is deleted.
    #[serde(default)]
    pub body: String,
    pub version: i64,
    #[serde(alias = "actualAuthor")]
    pub author: DecisionCommentAuthor,
    pub created_at: String,
    #[serde(default)]
    pub edited_at: Option<String>,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub reply_count: u32,
    #[serde(default)]
    pub mentions: Vec<MentionStatus>,
    /// The server's answer to whether the caller may edit or delete the
    /// comment, when it gives one.
    #[serde(default)]
    pub can_edit: Option<bool>,
    #[serde(default)]
    pub can_delete: Option<bool>,
}

/// Who wrote a comment, in either shape the API names its people.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionCommentAuthor {
    pub user_id: String,
    pub display_name: String,
    #[serde(default)]
    pub kind: Option<String>,
}

impl DecisionComment {
    pub fn deleted(&self) -> bool {
        self.deleted_at.is_some()
    }
}

impl std::fmt::Debug for DecisionComment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DecisionComment")
            .field("id", &self.id)
            .field("parent_comment_id", &self.parent_comment_id)
            .field("body", &"[redacted]")
            .field("author_id", &self.author.user_id)
            .field("version", &self.version)
            .field("reply_count", &self.reply_count)
            .finish_non_exhaustive()
    }
}
