//! Comments on a document: its threads, on the whole document or on a passage
//! of its text, and what the person writes under them.
//!
//! A [`Discussion`] holds one document's threads and the text not yet sent. The
//! app keeps one per document ([`Discussions`]), so every window shows the same
//! and unsent text outlives the document's tab. A [`CommentsPane`] draws it in
//! one window.

mod actions;
mod board;
mod discussion;
mod discussions;
mod forms;
mod pane;
mod placement;
mod reading;
mod row;
mod writes;

#[cfg(test)]
mod tests;

pub(crate) use board::{InspectorPage, can_follow, in_inspector, inspector_tabs};
pub(super) use board::{OpenComments, in_page, passages};
pub(crate) use discussions::{forget_other_accounts, quit_warning};

use subspace_api_client::documents::DocumentPassage;

/// Where the person writes: a new comment, a reply under a root comment, or a
/// change to a comment of their own.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) enum Slot {
    New,
    Reply(String),
    Edit(String),
}

/// What a write began at, which is where its refusal shows.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) enum Place {
    Form(Slot),
    Delete(String),
    Resolve(String),
}

/// Text that is not sent yet.
#[derive(Clone, Default)]
pub(super) struct Draft {
    pub(super) text: String,
    /// What it started as, which is nothing to lose.
    original: String,
    /// What a new comment is about, unless it is the whole document.
    pub(super) passage: Option<DocumentPassage>,
    /// The version that an edit goes over.
    version: i64,
    /// Whether a write of it was refused since the threads were read.
    refused: bool,
}

impl Draft {
    fn edit(body: &str, version: i64) -> Self {
        Self {
            text: body.to_owned(),
            original: body.to_owned(),
            version,
            ..Self::default()
        }
    }

    pub(super) fn original(&self) -> &str {
        &self.original
    }

    fn unsent(&self) -> bool {
        self.text != self.original && !self.text.trim().is_empty()
    }
}
