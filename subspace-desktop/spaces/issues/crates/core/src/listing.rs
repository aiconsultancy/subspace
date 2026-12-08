//! What the list has read this session and why a read gave no list (spec
//! sections 3, 5 and 7). Pure state: the views draw it and the hub's
//! results change it.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use subspace_api_client::hub::ScopeGeneration;
use subspace_api_client::model::IssueListItem;

use crate::model::StateKind;

/// Activating the board reads the list again once its last read is older.
pub(crate) const STALE_AFTER: Duration = Duration::from_secs(60);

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
    groups: Vec<IssueGroup>,
    read_at: Instant,
}

impl Content {
    pub fn groups(&self) -> &[IssueGroup] {
        &self.groups
    }

    pub fn read_at(&self) -> Instant {
        self.read_at
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Status {
    Idle,
    Loading,
    Failed(Failure),
}

/// One grouped list as the hub read it: its scope and installation counter.
/// Its groups' pages leave it as it is; any replacement list, from a
/// Reload, a stale activation or a cursor's recovery, has another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListId {
    pub(crate) generation: ScopeGeneration,
    pub(crate) installation: u64,
}

/// The list's content and read status for the current scope.
///
/// The rows and the status are private: a caller changes them through the
/// transitions below, so rows and a read status cannot be paired at will. Only
/// the Offline failure keeps rows; every other failure clears them.
#[derive(Debug, Clone)]
pub struct Listing {
    hidden_subissues_count: Option<u32>,
    my_issues_count: Option<u32>,
    content: Option<Content>,
    status: Status,
    /// Completed empty first pages in `paged_for`. Pending reads are separate:
    /// a refresh cancels them without ending their groups. State ids only.
    paged: HashSet<String>,
    pending: HashSet<String>,
    request_revision: u64,
    paged_for: Option<ListId>,
}

impl Default for Listing {
    fn default() -> Self {
        Listing {
            hidden_subissues_count: None,
            my_issues_count: None,
            content: None,
            status: Status::Idle,
            paged: HashSet::new(),
            pending: HashSet::new(),
            request_revision: 0,
            paged_for: None,
        }
    }
}

impl Listing {
    pub fn content(&self) -> Option<&Content> {
        self.content.as_ref()
    }

    /// The rows the list read, for callers that only draw them.
    pub fn groups(&self) -> Option<&[IssueGroup]> {
        self.content.as_ref().map(Content::groups)
    }

    // qual:allow(dry, boilerplate) reason: "Rows and status stay private so callers cannot pair them at will."
    pub fn status(&self) -> &Status {
        &self.status
    }

    // qual:allow(dry, boilerplate) reason: "Rows and status stay private so callers cannot pair them at will."
    pub fn hidden_subissues_count(&self) -> Option<u32> {
        self.hidden_subissues_count
    }

    // qual:allow(dry, boilerplate) reason: "Rows and status stay private so callers cannot pair them at will."
    pub fn my_issues_count(&self) -> Option<u32> {
        self.my_issues_count
    }

    pub fn start_read(&mut self) {
        self.status = Status::Loading;
    }

    /// The read settled with no failure.
    pub fn idle(&mut self) {
        self.status = Status::Idle;
    }

    /// The hub's groups belong to `list`: a new list may read every first
    /// page again.
    pub fn follow_list(&mut self, list: Option<ListId>) -> bool {
        if self.paged_for == list {
            return false;
        }
        self.paged.clear();
        self.pending.clear();
        self.paged_for = list;
        true
    }

    pub fn follow_request(&mut self, revision: u64) {
        if self.request_revision != revision {
            self.pending.clear();
            self.request_revision = revision;
        }
    }

    /// The counts the hub read with this list.
    pub fn set_counts(
        &mut self,
        hidden_subissues_count: Option<u32>,
        my_issues_count: Option<u32>,
    ) {
        self.hidden_subissues_count = hidden_subissues_count;
        self.my_issues_count = my_issues_count;
    }

    /// When the rows were read, as the hub reports it.
    pub fn set_read_at(&mut self, read_at: Instant) {
        if let Some(content) = &mut self.content {
            content.read_at = read_at;
        }
    }

    pub fn loaded(&mut self, groups: Vec<IssueGroup>, now: Instant) {
        self.content = Some(Content {
            groups,
            read_at: now,
        });
        self.status = Status::Idle;
    }

    pub fn failed(&mut self, failure: Failure) {
        if !failure.keeps_content() {
            self.content = None;
        }
        self.status = Status::Failed(failure);
    }

    /// Forget rows and paging state when the connection or list changes.
    pub fn clear(&mut self) {
        self.drop_content();
        self.paged.clear();
        self.pending.clear();
        self.paged_for = None;
    }

    /// The hub carried no groups for this list: the rows go, and the counts
    /// and status stay for the caller's own transition.
    pub fn forget_groups(&mut self) {
        self.content = None;
    }

    /// Drops what was read but remembers which first pages were asked
    /// for, as while the board is hidden.
    pub fn drop_content(&mut self) {
        self.hidden_subissues_count = None;
        self.my_issues_count = None;
        self.content = None;
        self.status = Status::Idle;
    }

    /// Records that the group's first page was asked for.
    pub fn asked_first_page(&mut self, group: &str) {
        self.pending.insert(group.to_owned());
    }

    /// A group with nothing read yet: a first page to ask for, unless one
    /// was asked for already and came back empty.
    pub fn settle_unread(&mut self, groups: &mut [IssueGroup]) {
        for group in groups {
            if group.more != More::Loading
                && self.pending.remove(&group.key)
                && group.more == More::Unread
            {
                self.paged.insert(group.key.clone());
            }
            if group.more == More::Unread && self.paged.contains(&group.key) {
                group.more = More::None;
            }
        }
    }

    /// Never read, or read more than a minute ago, and not reading now.
    pub fn is_stale(&self, now: Instant) -> bool {
        if self.status == Status::Loading {
            return false;
        }
        self.content
            .as_ref()
            .is_none_or(|content| now.saturating_duration_since(content.read_at) > STALE_AFTER)
    }

    /// The failure shown over kept content: the Offline banner.
    pub fn offline(&self) -> Option<&Failure> {
        match (&self.content, &self.status) {
            (Some(_), Status::Failed(failure)) => Some(failure),
            _ => None,
        }
    }

    /// Issues in the list: the groups' totals, or their rows without one.
    pub fn issue_count(&self) -> Option<u32> {
        let groups = self.content.as_ref()?.groups();
        Some(
            groups
                .iter()
                .map(|group| group.total.unwrap_or(group.rows.len() as u32))
                .sum(),
        )
    }

    pub fn group_mut(&mut self, key: &str) -> Option<&mut IssueGroup> {
        self.content
            .as_mut()?
            .groups
            .iter_mut()
            .find(|group| group.key == key)
    }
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

#[cfg(test)]
#[path = "tests/listing.rs"]
pub(crate) mod tests;
