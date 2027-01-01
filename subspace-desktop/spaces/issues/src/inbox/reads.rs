//! The Inbox's reads: the unread counts, pages of notifications, the
//! records they are about and who sent them. Each runs off the UI thread
//! with the hub's account, and an older reply gives way to a newer read.

use std::collections::HashMap;
use std::time::Instant;

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::model::{Actor, Notification, NotificationFilter, Page, UnreadCounts};
use subspace_api_client::{Error, PageRequest};
use subspace_issues_core::inbox::Counts;

use super::{PAGE, Record, Target, now};
use crate::Issues;

/// When to read who sends notifications.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ActorsRead {
    /// After a read of the list, when a listed row names a sender that no
    /// read has named or failed to name yet, as after they joined.
    Unknown,
    /// On Reload.
    Always,
}

/// The focused row and the ones that `j` and `k` lead to.
const NEAR: usize = 3;

/// The most notifications the service lists in one page.
const MAX_PAGE: u32 = 200;

/// Why the list is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PageRead {
    /// The first page for filters just chosen.
    Start,
    /// Refresh: the listed rows again, the rows read here leaving Unread.
    Refresh,
    /// A hint from the update stream: the listed rows again, the rows read
    /// here kept.
    Follow,
    /// Show more: the page after the listed rows.
    More,
}

impl PageRead {
    /// How many rows the read covers: a page to start or to show more; to
    /// read the list again, every listed row in whole pages, so no loaded
    /// page and no selection in it is lost.
    fn wanted(self, listed: usize) -> u32 {
        match self {
            Self::Start | Self::More => PAGE,
            Self::Refresh | Self::Follow => {
                let listed = u32::try_from(listed).unwrap_or(u32::MAX);
                listed.div_ceil(PAGE).max(1).saturating_mul(PAGE)
            }
        }
    }

    /// The first page to ask for, given how many rows the read covers and
    /// where the next page starts.
    fn request(self, wanted: u32, next: Option<&String>) -> PageRequest {
        let mut page = PageRequest::default();
        page.limit = wanted.min(MAX_PAGE);
        page.cursor = (self == Self::More).then(|| next.cloned()).flatten();
        page
    }
}

/// Reads `wanted` rows from `page` on, following the service's cursors
/// past its page size. Blocking: call it off the UI thread.
fn read_range(
    client: &subspace_api_client::Client,
    (filter, unread_only): (&NotificationFilter, bool),
    mut page: PageRequest,
    wanted: u32,
) -> Result<Page<Notification>, Error> {
    let mut range = client.notifications(filter, unread_only, &page)?;
    let read = |range: &Page<Notification>| u32::try_from(range.items.len()).unwrap_or(u32::MAX);
    while read(&range) < wanted
        && let Some(cursor) = range.next_cursor.take()
    {
        page.cursor = Some(cursor);
        page.limit = (wanted - read(&range)).min(MAX_PAGE);
        let next = client.notifications(filter, unread_only, &page)?;
        range.items.extend(next.items);
        range.next_cursor = next.next_cursor;
    }
    Ok(range)
}

// qual:allow(coupling, oi) reason: "The Inbox's reads hand the hub's client to the background and apply each reply to the board's Inbox state."
impl Issues {
    pub(crate) fn read_inbox_counts(&mut self, cx: &mut Context<Self>) {
        let Some(hub) = self.inbox.hub() else { return };
        if !self.inbox.available() {
            return;
        }
        self.inbox.counts_asked += 1;
        let asked = (self.inbox.era(), self.inbox.counts_asked);
        cx.spawn(async move |this, cx| {
            let (documents, read) = cx
                .background_spawn(async move {
                    let read = hub.call(|client| client.notification_counts());
                    let supported = hub.call(|client| client.supports_document_comments()).ok();
                    (supported, read)
                })
                .await;
            _ = this.update(cx, |this, cx| {
                if this.inbox.current(asked.0)
                    && asked.1 == this.inbox.counts_asked
                    && let Some(supported) = documents
                {
                    this.inbox.documents = Some(supported);
                    let chip = subspace_issues_core::inbox::Chip::Documents;
                    if !supported && this.inbox.filter.chips.contains(&chip) {
                        this.toggle_inbox_chip(chip, cx);
                    }
                }
                this.counts_read(asked, read, cx);
            });
        })
        .detach();
    }

    fn counts_read(
        &mut self,
        (era, asked): (u64, u64),
        read: Result<UnreadCounts, Error>,
        cx: &mut Context<Self>,
    ) {
        if !self.inbox.current(era) || asked != self.inbox.counts_asked {
            return;
        }
        match read {
            Ok(counts) => self.inbox.counts = Some(Counts::new(counts)),
            Err(Error::NotFound) => return self.drop_inbox(cx),
            Err(_) => {}
        }
        cx.notify();
    }

    pub(crate) fn read_inbox_page(&mut self, read: PageRead, cx: &mut Context<Self>) {
        let Some(hub) = self.inbox.hub() else { return };
        if read == PageRead::More && (self.inbox.loading || self.inbox.next.is_none()) {
            return;
        }
        if read != PageRead::More {
            self.inbox.generation += 1;
            self.inbox.rows.read_asked();
        }
        let generation = (self.inbox.era(), self.inbox.generation);
        let filter = self.inbox.filter.request();
        let unread_only = self.inbox.unread_only();
        let wanted = read.wanted(self.inbox.rows.items().len());
        let page = read.request(wanted, self.inbox.next.as_ref());
        self.inbox.loading = true;
        cx.spawn(async move |this, cx| {
            let reply = cx
                .background_spawn(async move {
                    hub.call(|client| read_range(client, (&filter, unread_only), page, wanted))
                })
                .await;
            _ = this.update(cx, |this, cx| this.page_read(read, generation, reply, cx));
        })
        .detach();
        cx.notify();
    }

    fn page_read(
        &mut self,
        read: PageRead,
        (era, generation): (u64, u64),
        reply: Result<Page<Notification>, Error>,
        cx: &mut Context<Self>,
    ) {
        if !self.inbox.current(era) || generation != self.inbox.generation {
            return;
        }
        self.inbox.loading = false;
        match reply {
            Ok(page) => self.adopt_page(read, page, cx),
            Err(Error::NotFound) => return self.drop_inbox(cx),
            Err(error) => self.inbox.failure = Some(error.to_string()),
        }
        cx.notify();
    }

    fn adopt_page(&mut self, read: PageRead, page: Page<Notification>, cx: &mut Context<Self>) {
        let inbox = &mut self.inbox;
        let listed = inbox.rows.items().iter().map(|row| (&row.id, row));
        let listed: HashMap<_, _> = listed.collect();
        let mut stale = Vec::new();
        for item in &page.items {
            let before = listed.get(&item.id).copied();
            if before.is_none_or(|row| row.record_identifier != item.record_identifier) {
                inbox.records.compare(item);
            }
            if read.may_change(before, item) {
                stale.extend(Target::of(item));
            }
        }
        match read {
            PageRead::Start | PageRead::Refresh => inbox.rows.start(page.items),
            PageRead::Follow => inbox.rows.refresh(page.items),
            PageRead::More => inbox.rows.append(page.items),
        }
        inbox.next = page.next_cursor;
        inbox.failure = None;
        inbox.refreshed = Some(Instant::now());
        inbox.selection.retain(&inbox.rows.ids());
        let changed = read == PageRead::Refresh || !stale.is_empty();
        inbox.records.expire(stale);
        self.preview_selection(changed, cx);
        self.read_inbox_actors(ActorsRead::Unknown, cx);
    }

    /// Reads the records that the inspector shows now or after the next
    /// `j` or `k`, and those of rows whose identifier is missing or disputed,
    /// where they are not read, failed last time or are due again. So is the
    /// one of the row under the pointer, whose menu says whether the person
    /// follows the issue. The one that the inspector shows comes first, on its
    /// own.
    pub(super) fn read_inbox_records(&mut self, cx: &mut Context<Self>) {
        let order = self.inbox.order(&now());
        let chosen = self.chosen_inbox_ids();
        let inbox = &mut self.inbox;
        // While rows are checked the focus may be away from the only one.
        let shown = match chosen.as_slice() {
            [id] => inbox.rows.get(id),
            _ => None,
        };
        let focus = inbox.selection.focus();
        let at = order.iter().position(|id| focus == Some(id)).unwrap_or(0);
        let near = order.iter().skip(at.saturating_sub(1)).take(NEAR);
        let near = near.filter_map(|id| inbox.rows.get(id));
        let records = &inbox.records;
        let unsure =
            |item: &&Notification| item.record_identifier.is_none() || records.disputed(item);
        let unsure: Vec<_> = inbox.rows.items().iter().filter(unsure).collect();
        let hovered = inbox.hovered.as_ref().and_then(|id| inbox.rows.get(id));
        let first = inbox.records.take_wanted(shown);
        let rest = inbox
            .records
            .take_wanted(hovered.into_iter().chain(near).chain(unsure));
        for wanted in [first, rest] {
            self.spawn_record_reads(wanted, cx);
        }
    }

    /// The pointer reached a row, whose record alone is read if it is due, or
    /// left it.
    pub(crate) fn hover_inbox_row(&mut self, id: &str, reached: bool, cx: &mut Context<Self>) {
        let hovered = &mut self.inbox.hovered;
        if reached {
            *hovered = Some(id.to_owned());
            let wanted = self.inbox.records.take_wanted(self.inbox.rows.get(id));
            self.spawn_record_reads(wanted, cx);
        } else if hovered.as_deref() == Some(id) {
            *hovered = None;
        }
    }

    fn spawn_record_reads(&mut self, wanted: Vec<Target>, cx: &mut Context<Self>) {
        let Some(hub) = self.inbox.hub().filter(|_| !wanted.is_empty()) else {
            return;
        };
        let era = self.inbox.era();
        cx.spawn(async move |this, cx| {
            let reads = cx
                .background_spawn(async move { hub.call(|client| Ok(read_all(&wanted, client))) })
                .await;
            _ = this.update(cx, |this, cx| {
                // A hub that stopped meanwhile replaced the records already.
                if let Ok(reads) = reads
                    && this.inbox.current(era)
                {
                    this.records_read(reads, cx);
                }
            });
        })
        .detach();
    }

    pub(crate) fn records_read(
        &mut self,
        reads: Vec<(Target, Result<Record, Error>)>,
        cx: &mut Context<Self>,
    ) {
        if self.inbox.records.finish(reads) {
            self.read_inbox_records(cx);
        }
        cx.notify();
    }

    /// Reads who sends notifications, one read at a time: at most once for
    /// each read of the list, and on Reload.
    pub(crate) fn read_inbox_actors(&mut self, when: ActorsRead, cx: &mut Context<Self>) {
        let Some(hub) = self.inbox.hub() else { return };
        let wanted = when == ActorsRead::Always || self.inbox.unknown_senders().next().is_some();
        if self.inbox.actors_reading || !wanted {
            return;
        }
        self.inbox.actors_reading = true;
        let era = self.inbox.era();
        cx.spawn(async move |this, cx| {
            let read = cx
                .background_spawn(async move { hub.call(|client| client.notification_actors()) })
                .await;
            _ = this.update(cx, |this, cx| this.actors_read(era, read, cx));
        })
        .detach();
    }

    fn actors_read(&mut self, era: u64, read: Result<Vec<Actor>, Error>, cx: &mut Context<Self>) {
        if !self.inbox.current(era) {
            return;
        }
        self.inbox.actors_reading = false;
        // On failure, asked again with the next read of the list.
        if let Ok(actors) = read {
            let named = actors.into_iter().map(|actor| (actor.id.clone(), actor));
            self.inbox.actors = named.collect();
            self.inbox.actors_unnamed.clear();
            self.inbox.actors_unnamed = self.inbox.unknown_senders().cloned().collect();
        }
        cx.notify();
    }
}

impl PageRead {
    /// Whether the record of `item`, which was listed as `before`, may have
    /// changed: on Refresh, and on a hint if the row is new or changed.
    fn may_change(self, before: Option<&Notification>, item: &Notification) -> bool {
        match self {
            Self::Refresh => true,
            Self::Follow => before != Some(item),
            Self::Start | Self::More => false,
        }
    }
}

fn read_all(
    wanted: &[Target],
    client: &subspace_api_client::Client,
) -> Vec<(Target, Result<Record, Error>)> {
    wanted
        .iter()
        .map(|target| (target.clone(), target.read(client)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::PageRead;

    #[test]
    fn a_reread_covers_the_listed_rows_in_whole_pages() {
        let next = "after".to_owned();
        assert_eq!(PageRead::Start.wanted(60), 25);
        assert_eq!(PageRead::Start.request(25, Some(&next)).cursor, None);
        assert_eq!(PageRead::Refresh.wanted(0), 25);
        assert_eq!(PageRead::Follow.wanted(26), 50);
        assert_eq!(PageRead::Refresh.wanted(900), 900);
        assert_eq!(
            PageRead::Refresh.request(900, None).limit,
            200,
            "then the cursors"
        );
        let more = PageRead::More.request(25, Some(&next));
        assert_eq!((more.limit, more.cursor.as_deref()), (25, Some("after")));
    }
}
