//! The notifications the Inbox lists. A row read while Unread shows stays
//! until the filters change, so the list does not move under the pointer,
//! but its read state is the service's whenever a read lists it. Mark read
//! for everything the filters match takes its rows away at once, and its
//! Undo puts them back.

use std::collections::BTreeSet;

use subspace_api_client::model::Notification;

/// The listed notifications, newest first.
#[derive(Debug, Clone, Default)]
pub struct Rows {
    items: Vec<Notification>,
    /// Rows read here while they were listed, kept for these filters.
    pinned: BTreeSet<String>,
}

/// What a Mark read for every match changed, kept for its Undo.
#[derive(Debug, Clone, Default)]
pub struct Marked {
    ids: Vec<String>,
    removed: Vec<Notification>,
}

impl Marked {
    /// Every notification the mark covered, listed or not.
    pub fn ids(&self) -> &[String] {
        &self.ids
    }
}

impl Rows {
    pub fn items(&self) -> &[Notification] {
        &self.items
    }

    pub fn ids(&self) -> Vec<String> {
        self.items.iter().map(|item| item.id.clone()).collect()
    }

    pub fn get(&self, id: &str) -> Option<&Notification> {
        self.items.iter().find(|item| item.id == id)
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// The first page for filters just chosen: nothing is kept.
    pub fn start(&mut self, fresh: Vec<Notification>) {
        self.pinned.clear();
        self.items = fresh;
        sort(&mut self.items);
    }

    /// The list read again for the same filters. A row read here stays
    /// listed even when the read no longer lists it, as Unread no longer
    /// does; when the read lists it, the read's state wins.
    pub fn refresh(&mut self, fresh: Vec<Notification>) {
        let listed: BTreeSet<&str> = fresh.iter().map(|item| item.id.as_str()).collect();
        let kept: Vec<Notification> = self
            .items
            .drain(..)
            .filter(|item| self.pinned.contains(&item.id) && !listed.contains(item.id.as_str()))
            .collect();
        let mut items = fresh;
        items.extend(kept);
        sort(&mut items);
        self.items = items;
    }

    /// The next page, after the rows already listed.
    pub fn append(&mut self, page: Vec<Notification>) {
        let new: Vec<Notification> = page
            .into_iter()
            .filter(|item| self.get(&item.id).is_none())
            .collect();
        self.items.extend(new);
        sort(&mut self.items);
    }

    /// Marks rows read or unread here, as the service now has them. A row
    /// read here stays listed for these filters.
    pub fn mark(&mut self, ids: &[String], read: bool) {
        for item in self.items.iter_mut().filter(|item| ids.contains(&item.id)) {
            item.is_read = read;
            if read {
                self.pinned.insert(item.id.clone());
            } else {
                self.pinned.remove(&item.id);
            }
        }
    }

    /// Mark read for every match: the rows go from Unread at once, or turn
    /// read in All.
    pub fn mark_all(&mut self, ids: Vec<String>, unread_only: bool) -> Marked {
        let covered = |item: &Notification| ids.contains(&item.id);
        let mut removed = Vec::new();
        if unread_only {
            let (gone, kept) = self.items.drain(..).partition(|item| covered(item));
            removed = gone;
            self.items = kept;
        }
        for item in self.items.iter_mut().filter(|item| covered(item)) {
            item.is_read = true;
        }
        Marked { ids, removed }
    }

    /// Undo of [`Self::mark_all`]: every row it covered is unread again,
    /// and the rows it took away come back.
    pub fn undo(&mut self, marked: Marked) {
        for item in self
            .items
            .iter_mut()
            .filter(|item| marked.ids.contains(&item.id))
        {
            item.is_read = false;
            self.pinned.remove(&item.id);
        }
        let restored = marked.removed.into_iter().map(|mut item| {
            item.is_read = false;
            item
        });
        self.append(restored.collect());
    }
}

/// Newest first, then by id in ascending order, as the service lists them.
fn sort(items: &mut [Notification]) {
    items.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
}
