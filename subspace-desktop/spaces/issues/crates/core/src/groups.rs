//! The parts of a list read: its groups, why a read gave no list, and the
//! list's identity.

use std::time::Instant;

use subspace_api_client::hub::ScopeGeneration;
use subspace_api_client::model::IssueListItem;

use crate::model::StateKind;

/// One state group of the list, from the grouped read: a workflow state of
/// one project, or a state type for All projects.
#[derive(Debug, Clone)]
pub struct IssueGroup {
    /// The group's position in the hub's list, which its pages name.
    pub index: usize,
    /// The workflow state's id, or the state type for All projects.
    pub key: String,
    pub name: String,
    pub kind: StateKind,
    /// Subspace API's total for the group, when the read gives one.
    pub total: Option<u32>,
    pub rows: Vec<IssueListItem>,
    pub more: More,
}

/// The rows past the loaded ones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum More {
    /// Every row is loaded.
    None,
    /// A cursor waits: the next page is read near the group's end.
    Available,
    /// A folded Done, Cancelled or Duplicate group, read when unfolded.
    Unread,
    Loading,
    /// *Couldn't load more*, with Retry.
    Failed,
}

/// Why a read gave no list. Only the board's own wording reaches the
/// screen; nothing from a response body does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    Edge,
    Forbidden,
    /// A NETT account with several organisations must choose one.
    Organisation,
    Unexpected {
        status: Option<u16>,
    },
    Network,
    Offline,
}

impl Failure {
    /// Only losing the connection keeps what this session already read,
    /// under the Offline banner; any other failure stands in for the list.
    pub(crate) fn keeps_content(&self) -> bool {
        *self == Failure::Offline
    }

    /// States about the account rather than the list hide the tabs and
    /// toolbar, which can't help.
    pub(crate) fn is_account_level(&self) -> bool {
        matches!(
            self,
            Failure::Edge | Failure::Forbidden | Failure::Organisation
        )
    }
}

/// What the list read, and when.
#[derive(Debug, Clone)]
pub struct Content {
    pub(crate) groups: Vec<IssueGroup>,
    pub(crate) read_at: Instant,
}

impl Content {
    pub fn groups(&self) -> &[IssueGroup] {
        &self.groups
    }

    pub fn read_at(&self) -> Instant {
        self.read_at
    }
}

/// One grouped list as the hub read it: its scope and installation counter.
/// Its groups' pages leave it as it is; any replacement list, from a
/// Reload, a stale activation or a cursor's recovery, has another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListId {
    pub(crate) generation: ScopeGeneration,
    pub(crate) installation: u64,
}

/// Hide empty groups during search and prefer an exact issue identifier.
pub fn prepare_search_groups(groups: &mut Vec<IssueGroup>, query: &str) {
    if query.is_empty() {
        return;
    }
    groups.retain(|group| !group.rows.is_empty() || group.total != Some(0));
    if let Some((index, row)) = exact_search_match(groups, query) {
        let mut group = groups.swap_remove(index);
        group.rows = vec![group.rows.swap_remove(row)];
        group.total = Some(1);
        group.more = More::None;
        groups.clear();
        groups.push(group);
    }
}

pub fn exact_search_match(groups: &[IssueGroup], query: &str) -> Option<(usize, usize)> {
    groups.iter().enumerate().find_map(|(index, group)| {
        let row = group
            .rows
            .iter()
            .position(|item| item.fields.identifier.eq_ignore_ascii_case(query))?;
        Some((index, row))
    })
}

const SECONDS_PER_MINUTE: u64 = 60;
const MINUTES_PER_HOUR: u64 = 60;

/// *updated n min ago*, from the last read.
pub fn updated(read_at: Instant, now: Instant) -> String {
    let minutes = now.saturating_duration_since(read_at).as_secs() / SECONDS_PER_MINUTE;
    match minutes {
        0 => "updated just now".to_owned(),
        1..MINUTES_PER_HOUR => format!("updated {minutes} min ago"),
        _ => format!("updated {} h ago", minutes / MINUTES_PER_HOUR),
    }
}
