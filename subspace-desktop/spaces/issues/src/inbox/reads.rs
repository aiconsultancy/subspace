//! The Inbox's reads: the unread counts, pages of notifications, the
//! records they are about and who sent them. Each runs off the UI thread
//! with the hub's account, and an older reply gives way to a newer read.

use std::time::Instant;

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::model::{Actor, Notification, Page, UnreadCounts};
use subspace_api_client::{Error, PageRequest};
use subspace_issues_core::inbox::Counts;

use super::{PAGE, Record, Target};
use crate::Issues;

/// The most notifications one read lists again.
const MAX_REREAD: u32 = 200;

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
    /// The page to ask for, given how many rows are listed and where the
    /// next page starts.
    fn request(self, listed: usize, next: Option<&String>) -> PageRequest {
        let limit = match self {
            Self::Start | Self::More => PAGE,
            Self::Refresh | Self::Follow => {
                let listed = u32::try_from(listed).unwrap_or(MAX_REREAD);
                listed
                    .div_ceil(PAGE)
                    .max(1)
                    .saturating_mul(PAGE)
                    .min(MAX_REREAD)
            }
        };
        let mut page = PageRequest::default();
        page.limit = limit;
        page.cursor = (self == Self::More).then(|| next.cloned()).flatten();
        page
    }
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
            let read = cx
                .background_spawn(async move { hub.call(|client| client.notification_counts()) })
                .await;
            _ = this.update(cx, |this, cx| this.counts_read(asked, read, cx));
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
        }
        let generation = (self.inbox.era(), self.inbox.generation);
        let filter = self.inbox.filter.request();
        let unread_only = self.inbox.unread_only();
        let page = read.request(self.inbox.rows.items().len(), self.inbox.next.as_ref());
        self.inbox.loading = true;
        cx.spawn(async move |this, cx| {
            let reply = cx
                .background_spawn(async move {
                    hub.call(|client| client.notifications(&filter, unread_only, &page))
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
        match read {
            PageRead::Start | PageRead::Refresh => inbox.rows.start(page.items),
            PageRead::Follow => inbox.rows.refresh(page.items),
            PageRead::More => inbox.rows.append(page.items),
        }
        inbox.next = page.next_cursor;
        inbox.failure = None;
        inbox.refreshed = Some(Instant::now());
        inbox.selection.retain(&inbox.rows.ids());
        self.read_inbox_records(cx);
        self.read_inbox_actors(cx);
    }

    /// Reads the records of listed rows that are not read yet.
    fn read_inbox_records(&mut self, cx: &mut Context<Self>) {
        let Some(hub) = self.inbox.hub() else { return };
        let wanted = self.inbox.records.take_wanted(self.inbox.rows.items());
        if wanted.is_empty() {
            return;
        }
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
                    this.inbox.records.finish(reads);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// Reads who sends notifications, once for each hub.
    fn read_inbox_actors(&mut self, cx: &mut Context<Self>) {
        let Some(hub) = self.inbox.hub() else { return };
        if std::mem::replace(&mut self.inbox.actors_asked, true) {
            return;
        }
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
        match read {
            Ok(actors) => {
                let named = actors.into_iter().map(|actor| (actor.id.clone(), actor));
                self.inbox.actors = named.collect();
            }
            // Asked again with the next page.
            Err(_) => self.inbox.actors_asked = false,
        }
        cx.notify();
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
        assert_eq!(PageRead::Start.request(60, Some(&next)).limit, 25);
        assert_eq!(PageRead::Start.request(60, Some(&next)).cursor, None);
        assert_eq!(PageRead::Refresh.request(0, None).limit, 25);
        assert_eq!(PageRead::Follow.request(26, None).limit, 50);
        assert_eq!(PageRead::Refresh.request(900, None).limit, 200);
        let more = PageRead::More.request(25, Some(&next));
        assert_eq!((more.limit, more.cursor.as_deref()), (25, Some("after")));
    }
}
