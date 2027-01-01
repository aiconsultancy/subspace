//! The Inbox: the signed-in person's notifications, a view in Issues beside
//! the issue lists. It reads them from the API a page at a time, with the
//! unread counts for its badge and filters. The API tells of a notification
//! only while Issues follows no project, so the Inbox reads again when the
//! Space activates, on Refresh, after its own writes, when the update stream
//! hints at a change or comes back, and every few minutes on its own while
//! automatic refresh is on.
//! Notifications are not indexed for search or kept in the search cache.

mod choose;
pub(crate) mod comments;
pub(crate) mod keys;
mod reads;
mod records;
mod replies;
mod watch;
mod writes;

use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Instant;

use gpui_kit::{Context, ScrollHandle, Task, Window};
use subspace_api_client::hub::Hub;
use subspace_api_client::model::{Actor, Notification};
use subspace_issues_core::inbox::{
    Chip, Counts, Day, InboxFilter, Line, Rows, Selection, Shown, lines,
};

pub(crate) use reads::PageRead;
pub(crate) use records::{Record, Records, Target, sender, sender_name};

use crate::Issues;
use crate::navigator::Pane;
use reads::ActorsRead;

/// How many notifications a page lists.
pub(crate) const PAGE: u32 = 25;

#[derive(Default)]
pub(crate) struct Inbox {
    /// The origin and account (`Hub::origin_and_account`) whose service
    /// answered that it has no inbox, whatever its capabilities say. It
    /// stays while the Inbox starts again for them, as after an access
    /// change or a reconnect.
    missing: Option<(String, u64)>,
    pub(crate) filter: InboxFilter,
    pub(crate) preview: Option<comments::Preview>,
    pub(crate) replies: HashMap<comments::Source, replies::Draft>,
    pub(crate) rows: Rows,
    pub(crate) selection: Selection,
    pub(crate) counts: Option<Counts>,
    /// Whether the service has comments on documents, and so notifications
    /// about them, once it has said.
    documents: Option<bool>,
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
    /// The row under the pointer.
    hovered: Option<String>,
    /// Who sends notifications, by user id.
    pub(crate) actors: HashMap<String, Actor>,
    /// A read of who sends notifications is on its way.
    pub(crate) actors_reading: bool,
    /// Senders of listed rows that the last read of who sends notifications
    /// did not name, such as a removed account: no list read asks for them
    /// again, though Reload does.
    actors_unnamed: HashSet<String>,
    /// The update-stream hints counted at the last read.
    hints: Option<u64>,
    /// When the list was last read for the current filters.
    pub(crate) refreshed: Option<Instant>,
    pub(crate) scroll: ScrollHandle,
    watch: Option<Task<()>>,
    /// The hub the Inbox reads with and its link's id. The Inbox attaches
    /// it on its own watch as well as when Issues shows, so the title bar's
    /// badge counts before Issues first shows and follows a new account
    /// while it is hidden.
    hub: Option<Hub>,
    hub_id: Option<u64>,
    /// The hub's scope at the last look.
    scope: Option<watch::Scope>,
    /// Moves each time the Inbox starts from nothing, so a reply, a write's
    /// outcome or an Undo from before is dropped.
    era: u64,
    /// When the counts, and the list while it shows, were last read again
    /// on the Inbox's own schedule.
    reconciled: Option<Instant>,
    /// The last write sent, which the next one waits for.
    lane: Option<Task<()>>,
}

impl Inbox {
    /// An empty Inbox that follows update-stream hints from the start, so
    /// the title bar's badge counts while the Space is hidden.
    pub(crate) fn new(cx: &mut Context<Issues>) -> Self {
        Self {
            watch: Some(watch::start(cx)),
            ..Self::default()
        }
    }

    /// Whether this service has an inbox: Subspace API's, or NETT's once its
    /// capability list names it, until its routes say otherwise.
    pub(crate) fn available(&self) -> bool {
        self.missing.is_none() && subspace_api_client::capabilities().notifications
    }

    /// The type chips that the service has notifications for.
    pub(crate) fn chips(&self) -> impl Iterator<Item = Chip> + use<> {
        let documents = self.documents == Some(true);
        let chips = Chip::ALL.into_iter();
        chips.filter(move |chip| documents || *chip != Chip::Documents)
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

    /// The identifier of the issue `id`, from its record or a listed row.
    pub(crate) fn issue_reference(&self, id: &str) -> Option<&str> {
        let target = Target::Issue(id.to_owned());
        let about = |row: &&Notification| Target::of(row).as_ref() == Some(&target);
        let listed = || self.rows.items().iter().find(about);
        let record = self.records.get(&target).and_then(Record::identifier);
        record
            .or_else(|| listed().map(|row| self.records.reference(row)))
            .filter(|identifier| !identifier.is_empty())
    }

    /// Senders of listed rows that no read of who sends notifications has
    /// named, or failed to name.
    fn unknown_senders(&self) -> impl Iterator<Item = &String> {
        let items = self.rows.items().iter();
        items
            .filter_map(|item| item.actor_user_id.as_ref())
            .filter(|id| !self.actors.contains_key(*id) && !self.actors_unnamed.contains(*id))
    }

    /// The list's lines: day headings, and the rows outside folded days.
    pub(crate) fn lines(&self, now: &chrono::DateTime<chrono::Local>) -> Vec<Line> {
        let times: Vec<_> = self
            .rows
            .items()
            .iter()
            .map(|item| item.created_at)
            .collect();
        lines(&times, &self.folded, now)
    }

    /// The rows the keys move through, in list order.
    pub(crate) fn order(&self, now: &chrono::DateTime<chrono::Local>) -> Vec<String> {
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
        self.lines(&now())
            .into_iter()
            .position(|line| self.row_of(line).is_some_and(|item| item.id == id))
    }

    /// The hub the Inbox reads with, while there is one.
    pub(crate) fn hub(&self) -> Option<Hub> {
        self.hub.clone()
    }

    /// Whether something started in `era` still belongs to this Inbox.
    pub(crate) fn current(&self, era: u64) -> bool {
        self.era == era
    }

    pub(crate) fn era(&self) -> u64 {
        self.era
    }

    /// Everything read under the last hub or scope goes with it: rows,
    /// counts, records, senders and the Undo of a mark. Replies still on
    /// their way are dropped when they land. A service without an inbox
    /// stays without one for the same origin and account.
    fn forget(&mut self) {
        let serving = self.hub.as_ref().map(Hub::origin_and_account);
        let missing = self
            .missing
            .take()
            .filter(|missing| serving.as_ref() == Some(missing));
        *self = Self {
            missing,
            watch: self.watch.take(),
            hub: self.hub.take(),
            hub_id: self.hub_id,
            scope: self.scope,
            era: self.era.wrapping_add(1),
            lane: self.lane.take(),
            ..Self::default()
        };
    }
}

/// Back in an Inbox already read for its filters, every loaded page is
/// read again in place and the selection stays; a fresh Inbox, or one whose
/// filters changed before their first page landed, reads its first page.
fn reopened(inbox: &Inbox) -> PageRead {
    if inbox.refreshed.is_some() {
        PageRead::Follow
    } else {
        PageRead::Start
    }
}

/// The reader's time, for day groups and row times. Its zone gives each
/// notification the offset at its own time, across daylight saving.
pub(crate) fn now() -> chrono::DateTime<chrono::Local> {
    chrono::Local::now()
}

// qual:allow(coupling, oi) reason: "The Inbox is a view of the board beside the issue lists and the activity feed; opening it closes them."
impl Issues {
    pub(crate) fn open_inbox(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.inbox.available() {
            return;
        }
        self.cancel_search_fallback();
        self.pane = Pane::Inbox;
        self.focus_list(window, cx);
        self.read_inbox_counts(cx);
        self.read_inbox_page(reopened(&self.inbox), cx);
    }

    /// A new hub or scope, as after an account or organisation change,
    /// starts the Inbox from nothing. A service without an inbox leaves no
    /// trace of it: the pane shows the list, read here unless the board is
    /// attaching the new hub and reads it then.
    pub(crate) fn reset_inbox(&mut self, cx: &mut Context<Self>) {
        self.inbox.forget();
        if !self.inbox.available() && matches!(self.pane, Pane::Inbox) {
            self.pane = Pane::List;
            if self.hub_id == self.inbox.hub_id {
                self.read_list(cx);
            }
        }
        self.inbox.reconciled = Some(Instant::now());
        self.read_inbox_counts(cx);
        if matches!(self.pane, Pane::Inbox) {
            self.read_inbox_page(PageRead::Start, cx);
        }
        cx.notify();
    }

    /// The service has no inbox: it goes, and the pane shows a list, until
    /// another origin or account.
    fn drop_inbox(&mut self, cx: &mut Context<Self>) {
        self.inbox.missing = self.inbox.hub.as_ref().map(Hub::origin_and_account);
        if matches!(self.pane, Pane::Inbox) {
            self.pane = Pane::List;
            self.read_list(cx);
        }
        cx.notify();
    }

    /// Refresh: the counts and the listed rows read again, the rows read
    /// here leaving Unread now. What shows stays until the reply.
    pub(crate) fn refresh_inbox(&mut self, cx: &mut Context<Self>) {
        self.read_inbox_counts(cx);
        self.read_inbox_page(PageRead::Refresh, cx);
        self.read_inbox_actors(ActorsRead::Always, cx);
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
