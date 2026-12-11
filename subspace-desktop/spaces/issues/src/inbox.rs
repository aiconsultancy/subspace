//! The Inbox: the signed-in person's notifications, a view in Issues beside
//! the issue lists. It reads them from the API a page at a time, with the
//! unread counts for its badge and filters. The API has no live notification
//! event, so the Inbox reads again when the Space activates, on Refresh,
//! after its own writes and when the update stream hints at a change.
//! Notifications are not indexed for search or kept in the search cache.

mod choose;
pub(crate) mod keys;
mod reads;
mod records;
mod writes;

use std::collections::{BTreeSet, HashMap};
use std::time::{Duration, Instant};

use gpui_kit::{Context, ScrollHandle, Task, Window};
use subspace_api_client::model::{Actor, Notification};
use subspace_issues_core::inbox::{Counts, Day, InboxFilter, Line, Rows, Selection, Shown, lines};

pub(crate) use reads::PageRead;
pub(crate) use records::{Record, Records, Target, sender, sender_name};

use crate::Issues;

/// How many notifications a page lists.
pub(crate) const PAGE: u32 = 25;
/// How often a hidden Space looks for update-stream hints, so the title
/// bar's badge follows changes made elsewhere.
const WATCH: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(crate) struct Inbox {
    pub(crate) visible: bool,
    /// The service answered that it has no inbox, whatever its capabilities say.
    missing: bool,
    pub(crate) filter: InboxFilter,
    pub(crate) rows: Rows,
    pub(crate) selection: Selection,
    pub(crate) counts: Option<Counts>,
    /// Where the next page starts, while there is one.
    pub(crate) next: Option<String>,
    pub(crate) loading: bool,
    /// Why the last read of the list failed.
    pub(crate) failure: Option<String>,
    /// Moves with each new read of the list, so an older reply is dropped.
    generation: u64,
    /// Moves with each read of the counts, for the same reason.
    counts_asked: u64,
    pub(crate) folded: BTreeSet<Day>,
    pub(crate) records: Records,
    /// Who sends notifications, by user id.
    pub(crate) actors: HashMap<String, Actor>,
    actors_asked: bool,
    /// The update-stream hints counted at the last read.
    hints: Option<u64>,
    pub(crate) refreshed: Option<Instant>,
    pub(crate) scroll: ScrollHandle,
    watch: Option<Task<()>>,
}

impl Inbox {
    /// An empty Inbox that follows update-stream hints from the start, so
    /// the title bar's badge counts while the Space is hidden.
    pub(crate) fn new(cx: &mut Context<Issues>) -> Self {
        Self {
            watch: Some(watch(cx)),
            ..Self::default()
        }
    }

    /// Whether this service has an inbox: Subspace API's, or NETT's once its
    /// capability list names it, until its routes say otherwise.
    pub(crate) fn available(&self) -> bool {
        !self.missing && subspace_api_client::capabilities().notifications
    }

    /// The important unread notifications: the badge's count.
    pub(crate) fn important(&self) -> usize {
        self.counts.as_ref().map_or(0, Counts::important)
    }

    pub(crate) fn mention_waiting(&self) -> bool {
        self.counts.as_ref().is_some_and(Counts::mention_waiting)
    }

    pub(crate) fn unread_only(&self) -> bool {
        self.filter.shown == Shown::Unread
    }

    pub(crate) fn notification(&self, id: &str) -> Option<&Notification> {
        self.rows.get(id)
    }

    /// The list's lines: day headings, and the rows outside folded days.
    pub(crate) fn lines(&self, now: chrono::DateTime<chrono::FixedOffset>) -> Vec<Line> {
        let times: Vec<_> = self
            .rows
            .items()
            .iter()
            .map(|item| item.created_at)
            .collect();
        lines(&times, &self.folded, now)
    }

    /// The rows the keys move through, in list order.
    pub(crate) fn order(&self, now: chrono::DateTime<chrono::FixedOffset>) -> Vec<String> {
        self.lines(now)
            .into_iter()
            .filter_map(|line| self.row_of(line))
            .map(|item| item.id.clone())
            .collect()
    }

    /// The notification a line shows, for a row.
    pub(crate) fn row_of(&self, line: Line) -> Option<&Notification> {
        match line {
            Line::Row(index) => self.rows.items().get(index),
            Line::Day { .. } => None,
        }
    }

    /// Where the row is among the list's lines, to scroll it into view.
    fn line_of(&self, id: &str) -> Option<usize> {
        self.lines(now())
            .into_iter()
            .position(|line| self.row_of(line).is_some_and(|item| item.id == id))
    }

    /// Everything read under the last hub goes with it.
    fn forget(&mut self) {
        let watch = self.watch.take();
        let visible = self.visible;
        *self = Self {
            visible,
            watch,
            ..Self::default()
        };
    }
}

/// The reader's time, for day groups and row times.
pub(crate) fn now() -> chrono::DateTime<chrono::FixedOffset> {
    chrono::Local::now().fixed_offset()
}

/// Looks for hints while the Space is hidden, when its own poll stops.
fn watch(cx: &mut Context<Issues>) -> Task<()> {
    cx.spawn(async move |this, cx| {
        loop {
            cx.background_executor().timer(WATCH).await;
            if this.update(cx, Issues::follow_inbox_hints).is_err() {
                return;
            }
        }
    })
}

// qual:allow(coupling, oi) reason: "The Inbox is a view of the board beside the issue lists and the activity feed; opening it closes them."
impl Issues {
    pub(crate) fn open_inbox(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.inbox.available() {
            return;
        }
        self.cancel_search_fallback();
        self.activity.visible = false;
        self.inbox.visible = true;
        self.focus_list(window, cx);
        self.read_inbox_counts(cx);
        self.read_inbox_page(PageRead::Start, cx);
    }

    /// Another view takes the pane. The rows stay for a quick return.
    /// Returns whether the Inbox showed.
    pub(crate) fn close_inbox(&mut self) -> bool {
        std::mem::take(&mut self.inbox.visible)
    }

    /// Activation reads the counts again, and the listed rows while the
    /// Inbox shows, keeping what shows until the reply.
    pub(crate) fn follow_inbox(&mut self, cx: &mut Context<Self>) {
        self.read_inbox_counts(cx);
        if self.inbox.visible {
            self.read_inbox_page(PageRead::Follow, cx);
        }
    }

    /// A new hub, as after an account or organisation change, starts the
    /// Inbox from nothing.
    pub(crate) fn reset_inbox(&mut self, cx: &mut Context<Self>) {
        self.inbox.forget();
        if self.hub.is_some() {
            self.read_inbox_counts(cx);
        }
        if self.inbox.visible {
            self.read_inbox_page(PageRead::Start, cx);
        }
    }

    /// The service has no inbox: it goes, and the pane shows a list.
    fn drop_inbox(&mut self, cx: &mut Context<Self>) {
        self.inbox.missing = true;
        if std::mem::take(&mut self.inbox.visible) {
            self.read_list(cx);
        }
        cx.notify();
    }

    /// Reads the counts again, and the list while it shows, when the update
    /// stream has hinted at a change since the last look.
    pub(crate) fn follow_inbox_hints(&mut self, cx: &mut Context<Self>) {
        let Some(hints) = self.hub.as_ref().map(subspace_api_client::hub::Hub::hints) else {
            return;
        };
        if self
            .inbox
            .hints
            .replace(hints)
            .is_none_or(|seen| seen == hints)
        {
            return;
        }
        self.follow_inbox(cx);
    }

    /// Refresh: the counts and the listed rows read again, the rows read
    /// here leaving Unread now. What shows stays until the reply.
    pub(crate) fn refresh_inbox(&mut self, cx: &mut Context<Self>) {
        self.read_inbox_counts(cx);
        self.read_inbox_page(PageRead::Refresh, cx);
    }

    /// Keeps the focused row in view.
    pub(crate) fn reveal_inbox_focus(&mut self, cx: &mut Context<Self>) {
        if let Some(line) = self
            .inbox
            .selection
            .focus()
            .and_then(|id| self.inbox.line_of(id))
        {
            self.inbox.scroll.scroll_to_item(line);
        }
        cx.notify();
    }

    /// The status bar's line while the Inbox shows, after `context`, the
    /// connection and account.
    pub(crate) fn inbox_status(&self, context: &str, now: Instant) -> String {
        if self.inbox.loading && self.inbox.rows.is_empty() {
            return format!("{context} · Loading the inbox…");
        }
        let counts = self
            .inbox
            .counts
            .as_ref()
            .map_or_else(String::new, |counts| {
                format!(
                    " · {} unread, {} important",
                    counts.total(),
                    counts.important()
                )
            });
        let read = self.inbox.refreshed.map_or_else(String::new, |at| {
            format!(" · {}", subspace_issues_core::listing::updated(at, now))
        });
        format!("{context} · Inbox{counts}{read}")
    }
}
