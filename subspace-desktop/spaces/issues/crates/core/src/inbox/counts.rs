//! What the unread counts say: the badge's important count and whether a
//! mention or an assignment waits, each chip's count under the other
//! filters, and how many a Mark read would cover.

use std::collections::BTreeSet;

use subspace_api_client::model::{UnreadCounts, UnreadGroup};

use super::filter::{Chip, InboxFilter, chip_of};

/// The API's unread counts, as the Inbox reads them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Counts {
    groups: Vec<UnreadGroup>,
}

impl Counts {
    pub fn new(counts: UnreadCounts) -> Self {
        Self {
            groups: counts.groups,
        }
    }

    /// Every unread notification.
    pub fn total(&self) -> usize {
        self.sum(|_| true)
    }

    /// The important ones: what the navigator and the Space's tab show.
    /// An agent's comment alone never counts.
    pub fn important(&self) -> usize {
        self.sum(UnreadGroup::important)
    }

    /// Whether a mention or an assignment is unread.
    pub fn mention_waiting(&self) -> bool {
        self.groups.iter().any(|group| {
            group.count > 0 && group.kind().is_some_and(|kind| kind.names_the_person())
        })
    }

    /// The unread ones `filter` matches: what Mark read covers.
    pub fn matching(&self, filter: &InboxFilter) -> usize {
        self.sum(|group| filter.matches(group.kind(), group.sender()))
    }

    /// The chip's unread count under the filter's other choices.
    pub fn chip(&self, chip: Chip, filter: &InboxFilter) -> usize {
        let others = InboxFilter {
            chips: BTreeSet::new(),
            ..filter.clone()
        };
        self.sum(|group| {
            chip_of(group.kind()) == Some(chip) && others.matches(group.kind(), group.sender())
        })
    }

    fn sum(&self, counted: impl Fn(&UnreadGroup) -> bool) -> usize {
        self.groups
            .iter()
            .filter(|group| counted(group))
            .map(|group| group.count as usize)
            .sum()
    }
}
