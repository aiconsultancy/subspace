//! One hub snapshot's list parts, adopted whole by the listing.

use std::time::Instant;

use crate::list_parts::{IssueGroup, ListId};
use crate::listing::Status;

/// The list parts of one hub snapshot: the groups read, the list and request
/// revision they belong to, and how that read ended. Only [`crate::sync::view`]
/// builds one, and `Listing::apply_snapshot` takes it whole, so one
/// snapshot's groups cannot be paired with another's paging identity.
// qual:allow(srp, god_struct) reason: "One snapshot's facts, read separately; only `view` builds them and only `apply_snapshot` takes them."
#[derive(Debug, Clone)]
pub struct ListSnapshot {
    pub(crate) groups: Option<Vec<IssueGroup>>,
    pub(crate) list_project: Option<String>,
    pub(crate) read_at: Option<Instant>,
    pub(crate) list: Option<ListId>,
    pub(crate) request_revision: u64,
    pub(crate) status: Status,
    pub(crate) hidden_subissues_count: Option<u32>,
    pub(crate) my_issues_count: Option<u32>,
}

impl ListSnapshot {
    /// The project the hub's groups were read for, as the hub names it.
    pub fn list_project(&self) -> Option<&str> {
        self.list_project.as_deref()
    }

    /// Whether the snapshot carried groups at all.
    pub fn has_groups(&self) -> bool {
        self.groups.is_some()
    }

    pub fn status(&self) -> &Status {
        &self.status
    }
}

/// A group page the caller must ask the hub for. The hub's index for the group
/// is resolved when the read begins, so the request can be sent even after a
/// failure has cleared the rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageRead {
    pub group: String,
    /// Fixed when the read begins: the hub index it names is not looked up again.
    pub index: usize,
    /// The list installation the read belongs to. The hub ignores the request
    /// when another list has replaced it in the meantime.
    pub list: Option<u64>,
}

/// What adopting one snapshot changed, for the caller's own reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdoptedList {
    /// The snapshot named another list, so results derived from the old one are stale.
    pub list_changed: bool,
    /// Groups whose first page the snapshot's read asked for.
    pub first_pages: Vec<PageRead>,
    /// The next page the caller chose to follow when no first page opened.
    pub next_page: Option<PageRead>,
}

#[cfg(test)]
#[path = "tests/snapshot.rs"]
mod tests;
