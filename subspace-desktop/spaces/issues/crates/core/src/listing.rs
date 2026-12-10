//! What the list has read this session and why a read gave no list (spec
//! sections 3, 5 and 7). Pure state: the views draw it and the hub's
//! results change it.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use subspace_api_client::hub::ScopeGeneration;

pub use crate::list_parts::{
    Content, Failure, IssueGroup, ListId, More, exact_search_match, prepare_search_groups, updated,
};
pub use crate::snapshot::{AdoptedList, ListSnapshot, PageRead};

/// Activating the board reads the list again once its last read is older.
pub(crate) const STALE_AFTER: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Status {
    Idle,
    Loading,
    Failed(Failure),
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
    /// A next page asked for while the list was read, read once it settles.
    deferred_more: Option<DeferredMore>,
}

/// A next page asked for while its list was read, and the scope it belongs
/// to. The scope, not the list installation, decides whether a successful
/// load of the same query keeps the request: every load replaces the
/// installation, even one that reads no new query.
#[derive(Debug, Clone)]
struct DeferredMore {
    scope: ScopeGeneration,
    group: String,
    /// Declined by the hub, which was reading a list the board had not seen
    /// yet: the next snapshot's request revision does not cancel it.
    refused: bool,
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
            deferred_more: None,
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

    /// Whether a next page waits for the list to settle.
    #[cfg(test)]
    pub(crate) fn more_deferred(&self) -> bool {
        self.deferred_more.is_some()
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
    pub(crate) fn follow_list(&mut self, list: Option<ListId>) -> bool {
        if self.paged_for == list {
            return false;
        }
        self.paged.clear();
        self.pending.clear();
        self.deferred_more = self
            .deferred_more
            .take()
            .filter(|deferred| list.is_some_and(|list| list.generation == deferred.scope));
        self.paged_for = list;
        true
    }

    pub(crate) fn follow_request(&mut self, revision: u64) {
        if self.request_revision != revision {
            self.pending.clear();
            self.deferred_more = self
                .deferred_more
                .take()
                .filter(|deferred| deferred.refused);
            self.request_revision = revision;
        }
    }

    /// The counts the hub read with this list.
    pub(crate) fn set_counts(
        &mut self,
        hidden_subissues_count: Option<u32>,
        my_issues_count: Option<u32>,
    ) {
        self.hidden_subissues_count = hidden_subissues_count;
        self.my_issues_count = my_issues_count;
    }

    /// When the rows were read, as the hub reports it.
    pub(crate) fn set_read_at(&mut self, read_at: Instant) {
        if let Some(content) = &mut self.content {
            content.read_at = read_at;
        }
    }

    pub(crate) fn loaded(&mut self, groups: Vec<IssueGroup>, now: Instant) {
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
        self.deferred_more = None;
        self.paged_for = None;
    }

    /// The hub carried no groups for this list: the rows go, and the counts
    /// and status stay for the caller's own transition.
    pub(crate) fn forget_groups(&mut self) {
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
    pub(crate) fn asked_first_page(&mut self, group: &str) {
        self.pending.insert(group.to_owned());
    }

    /// A group with nothing read yet: a first page to ask for, unless one
    /// was asked for already and came back empty.
    pub(crate) fn settle_unread(&mut self, groups: &mut [IssueGroup]) {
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

    fn group_mut(&mut self, key: &str) -> Option<&mut IssueGroup> {
        self.content
            .as_mut()?
            .groups
            .iter_mut()
            .find(|group| group.key == key)
    }

    /// Begin reading a group's first page: an unread group becomes Loading and
    /// records that its page was asked for, in one step. While the list itself
    /// is read the hub declines page reads, so none begins. Returns the read to
    /// ask for, if one began.
    pub fn read_first_page(&mut self, key: &str) -> Option<PageRead> {
        if self.status == Status::Loading {
            return None;
        }
        let group = self.group_mut(key)?;
        if group.more != More::Unread {
            return None;
        }
        group.more = More::Loading;
        let index = group.index;
        self.asked_first_page(key);
        Some(PageRead {
            group: key.to_owned(),
            index,
            list: self.paged_for.map(|list| list.installation),
        })
    }

    /// Begin reading a group's next page, when one waits or failed. While the
    /// list itself is read, none begins, as for a first page: the request is
    /// kept and begins once the list settles. Returns the read to ask for, if
    /// one began.
    pub fn read_more(&mut self, key: &str) -> Option<PageRead> {
        let waiting = self
            .group_mut(key)
            .is_some_and(|group| matches!(group.more, More::Available | More::Failed));
        if !waiting {
            return None;
        }
        if self.status == Status::Loading {
            self.deferred_more = Some(DeferredMore {
                scope: self.paged_for?.generation,
                group: key.to_owned(),
                refused: false,
            });
            return None;
        }
        let group = self.group_mut(key)?;
        group.more = More::Loading;
        Some(PageRead {
            group: key.to_owned(),
            index: group.index,
            list: self.paged_for.map(|list| list.installation),
        })
    }

    /// Puts back a read the hub declined, so the group is as it was before the
    /// read began. A first page the hub will not read is never read again; one
    /// it may read later is open to the next snapshot that shows it. A next
    /// page with `retry` is read again once the list settles.
    pub fn refuse_page(&mut self, key: &str, first: bool, retry: bool) {
        let scope = self.paged_for.map(|list| list.generation);
        let Some(group) = self.group_mut(key) else {
            return;
        };
        if group.more != More::Loading {
            return;
        }
        group.more = match (first, retry) {
            (true, true) => More::Unread,
            (true, false) => More::None,
            (false, _) => More::Available,
        };
        if first {
            self.pending.remove(key);
        } else if let (true, Some(scope)) = (retry, scope) {
            self.deferred_more = Some(DeferredMore {
                scope,
                group: key.to_owned(),
                refused: true,
            });
        }
    }

    /// The next page a request kept while the list was read, if it still waits.
    fn deferred_read(&mut self) -> Option<PageRead> {
        let group = self.deferred_more.take()?.group;
        self.read_more(&group)
    }

    /// Store the groups the hub read, shaped for `query`: empty groups during a
    /// search give way, an exact match is preferred, and the first pages of the
    /// groups `may_read` opens become Loading. A first page it opens is
    /// recorded as asked for, so an empty answer ends it rather than asking
    /// again on every snapshot. Returns the first pages the caller must read.
    fn show_groups(
        &mut self,
        mut groups: Vec<IssueGroup>,
        query: &str,
        may_read: impl Fn(&IssueGroup) -> bool,
    ) -> Vec<PageRead> {
        prepare_search_groups(&mut groups, query);
        self.settle_unread(&mut groups);
        let mut first_pages = Vec::new();
        for group in &mut groups {
            if may_read(group) && group.more == More::Unread {
                group.more = More::Loading;
                self.pending.insert(group.key.clone());
                first_pages.push(PageRead {
                    group: group.key.clone(),
                    index: group.index,
                    list: self.paged_for.map(|list| list.installation),
                });
            }
        }
        self.loaded(groups, Instant::now());
        first_pages
    }

    /// Begin the next page `choose` picks from the stored groups, if any.
    fn follow_page(
        &mut self,
        choose: impl FnOnce(&[IssueGroup]) -> Option<String>,
    ) -> Option<PageRead> {
        let key = choose(self.groups().unwrap_or_default())?;
        self.read_more(&key)
    }

    /// Adopt one snapshot's list: reconcile the list identity, request revision
    /// and counts, shape and store its groups, open the reads they call for,
    /// set the read time, and apply how the read ended. A new list or revision
    /// resets paging before the groups are settled, so the snapshot's groups
    /// are never kept against another snapshot's paging. The first pages of
    /// the groups `may_read` opens are read; when none is, the next page
    /// `choose_next_page` picks from the stored groups is. `choose_next_page`
    /// runs at most once, and only when no first page opened. While the
    /// snapshot's list is still being read the hub declines page reads, so
    /// neither begins. The reads carry the hub's group index, so the caller can
    /// ask for them even when the failure that follows clears the rows. A lost
    /// connection keeps the rows under the Offline banner; every other failure
    /// clears them.
    pub fn apply_snapshot(
        &mut self,
        snapshot: ListSnapshot,
        query: &str,
        may_read: impl Fn(&IssueGroup) -> bool,
        choose_next_page: impl FnOnce(&[IssueGroup]) -> Option<String>,
    ) -> AdoptedList {
        let list_changed = self.follow_list(snapshot.list);
        self.follow_request(snapshot.request_revision);
        self.set_counts(snapshot.hidden_subissues_count, snapshot.my_issues_count);
        let reading = snapshot.status != Status::Loading;
        let (first_pages, next_page) = match snapshot.groups {
            Some(groups) => {
                let first_pages =
                    self.show_groups(groups, query, |group| reading && may_read(group));
                let next_page = (reading && first_pages.is_empty())
                    .then(|| {
                        self.deferred_read()
                            .or_else(|| self.follow_page(choose_next_page))
                    })
                    .flatten();
                (first_pages, next_page)
            }
            None => {
                self.forget_groups();
                (Vec::new(), None)
            }
        };
        if let Some(read_at) = snapshot.read_at {
            self.set_read_at(read_at);
        }
        self.apply_status(snapshot.status);
        AdoptedList {
            list_changed,
            first_pages,
            next_page,
        }
    }

    /// A settled snapshot of `groups` for the list, revision and counts this
    /// listing follows.
    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn settled_read(&self, groups: Vec<IssueGroup>) -> ListSnapshot {
        ListSnapshot {
            groups: Some(groups),
            list_project: None,
            read_at: None,
            list: self.paged_for,
            request_revision: self.request_revision,
            status: Status::Idle,
            hidden_subissues_count: self.hidden_subissues_count,
            my_issues_count: self.my_issues_count,
        }
    }

    /// How a read ended, as the list shows it: a lost connection keeps the
    /// rows under the Offline banner; every other failure clears them.
    pub fn apply_status(&mut self, status: Status) {
        match status {
            Status::Idle => self.idle(),
            Status::Loading => self.start_read(),
            Status::Failed(Failure::Network) if self.content.is_some() => {
                self.failed(Failure::Offline);
            }
            Status::Failed(failure) => self.failed(failure),
        }
    }
}

#[cfg(test)]
#[path = "tests/listing.rs"]
pub(crate) mod tests;
