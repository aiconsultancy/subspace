//! What the person does in the Inbox: clicks and keys that select rows and
//! open their records, and the filters that choose what it lists.

use std::collections::HashSet;

use gpui_kit::{ClickEvent, Context, Window};
use subspace_api_client::model::NotificationFrom;
use subspace_framework::contracts::{
    decisions::{self, OpenDecision},
    documents::{self, OpenDocument},
};
use subspace_framework::dashboard::contracts::{self, MessageKey};
use subspace_framework::dashboard::{BoardNavigation, DashboardEvent, Toast};
use subspace_issues_core::inbox::{Chip, Day, InboxFilter, Shown};

use super::{PageRead, Record, Target, now};
use crate::Issues;

// qual:allow(coupling, oi) reason: "The Inbox's choices change its selection and filters and open records through the board's issue page and the Decisions and Documents contracts."
impl Issues {
    /// A click: alone it selects the row and reads it; Shift selects a run,
    /// Command adds the row or takes it away, and a double click opens it.
    pub(crate) fn click_inbox_row(&mut self, id: &str, event: &ClickEvent, cx: &mut Context<Self>) {
        if event.click_count() > 1 {
            self.open_inbox_item(id, cx);
        } else if event.modifiers().shift {
            let order = self.inbox.order(&now());
            self.inbox.selection.extend(id, &order);
        } else if event.modifiers().secondary(cx) {
            self.inbox.selection.toggle(id);
        } else {
            self.select_inbox_row(id, cx);
        }
        self.preview_selection(false, cx);
        cx.notify();
    }

    /// The row's check box adds it to the selection or takes it away.
    pub(crate) fn check_inbox_row(&mut self, id: &str, cx: &mut Context<Self>) {
        self.inbox.selection.toggle(id);
        self.preview_selection(false, cx);
        cx.notify();
    }

    /// Selects the row alone and reads it, as opening it in the inspector does.
    pub(crate) fn select_inbox_row(&mut self, id: &str, cx: &mut Context<Self>) {
        self.context_select_inbox_row(id, cx);
        self.mark_inbox(vec![id.to_owned()], true, cx);
    }

    /// Selects the row alone without reading it, as opening its menu does.
    /// Its record is read if it is missing.
    pub(crate) fn context_select_inbox_row(&mut self, id: &str, cx: &mut Context<Self>) {
        self.inbox.selection.select(id);
        self.read_inbox_records(&HashSet::new(), cx);
        self.preview_selection(false, cx);
        cx.notify();
    }

    /// `j` and `k`: the next row or the previous one; with Shift the run
    /// grows. A row that the keys select alone is read.
    pub(crate) fn step_inbox(
        &mut self,
        forward: bool,
        extend: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // A day heading the keyboard reached gives the keys back to the
        // list, so its rows show the ring and Enter opens the row.
        self.focus.focus(window, cx);
        let order = self.inbox.order(&now());
        if extend {
            self.inbox.selection.step_extend(forward, &order);
        } else if let Some(next) = self.inbox.selection.step(forward, &order)
            && !self.inbox.selection.checking()
        {
            self.mark_inbox(vec![next], true, cx);
        }
        self.reveal_inbox_focus(cx);
        self.preview_selection(false, cx);
    }

    /// `x`: the focused row joins the selection, or leaves it.
    pub(crate) fn check_inbox_focus(&mut self, cx: &mut Context<Self>) {
        if let Some(id) = self.inbox.selection.focus().map(str::to_owned) {
            self.check_inbox_row(&id, cx);
        }
    }

    /// `u`: the selection is read, or unread when all of it is read already.
    pub(crate) fn toggle_inbox_read(&mut self, cx: &mut Context<Self>) {
        let ids = self.chosen_inbox_ids();
        let read = self.inbox_mark_reads(&ids);
        self.mark_inbox(ids, read, cx);
    }

    /// Whether marking `ids` reads them: while any of them is unread.
    /// Otherwise it marks them unread.
    pub(crate) fn inbox_mark_reads(&self, ids: &[String]) -> bool {
        ids.iter().any(|id| {
            self.inbox
                .notification(id)
                .is_some_and(|item| !item.is_read)
        })
    }

    /// The selected rows, in list order.
    pub(crate) fn chosen_inbox_ids(&self) -> Vec<String> {
        let ids = self.inbox.rows.ids();
        let chosen = self.inbox.selection.chosen(&ids);
        chosen.into_iter().map(str::to_owned).collect()
    }

    /// `Enter`: opens the focused row.
    pub(crate) fn open_inbox_focus(&mut self, cx: &mut Context<Self>) {
        if let Some(id) = self.inbox.selection.focus().map(str::to_owned) {
            self.open_inbox_item(&id, cx);
        }
    }

    /// Esc: the rows chosen one by one go, then the single selection.
    /// False when nothing was selected, so Esc can do what it does elsewhere.
    pub(crate) fn escape_inbox(&mut self, cx: &mut Context<Self>) -> bool {
        let cleared = self.inbox.selection.escape();
        self.preview_selection(false, cx);
        cx.notify();
        cleared
    }

    pub(crate) fn clear_inbox_selection(&mut self, cx: &mut Context<Self>) {
        self.inbox.selection.clear();
        self.preview_selection(false, cx);
        cx.notify();
    }

    /// Opens what the notification is about, and reads it: an issue as a
    /// tab beside Inbox, a decision in Decisions, a document in Projects.
    pub(crate) fn open_inbox_item(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(notification) = self.inbox.notification(id) else {
            return;
        };
        let Some(target) = Target::of(notification) else {
            return;
        };
        let record = self.inbox.records.get(&target);
        let identifier = record.and_then(Record::identifier);
        let comment = notification.comment_id.as_deref();
        let era = self.inbox.era();
        let opened = match (&target, identifier) {
            (Target::Issue(issue), identifier) => {
                let reference = identifier.unwrap_or(issue).to_owned();
                let comment = comment.map(str::to_owned);
                self.open_detail(reference, cx);
                self.issue_view.jump_to_comment(comment);
                true
            }
            (Target::Decision(_), Some(identifier)) => open_elsewhere(
                (
                    MessageKey::request::<OpenDecision>(),
                    "Decisions is unavailable.",
                ),
                decision_link(identifier, comment),
                era,
                cx,
            ),
            (Target::Document(document), _) => open_elsewhere(
                (
                    MessageKey::request::<OpenDocument>(),
                    "Projects is unavailable.",
                ),
                document_link(document, comment),
                era,
                cx,
            ),
            (Target::Decision(_), None) if record.is_some() => {
                cx.emit(DashboardEvent::Toast(Toast::info(
                    "This decision has no identifier to open it by.",
                )));
                false
            }
            (Target::Decision(_), None) => {
                self.read_inbox_records(&HashSet::new(), cx);
                cx.emit(DashboardEvent::Toast(Toast::info(
                    "Reading the decision. Open it again in a moment.",
                )));
                false
            }
        };
        if opened {
            self.mark_inbox(vec![id.to_owned()], true, cx);
        }
    }

    pub(crate) fn set_inbox_shown(&mut self, shown: Shown, cx: &mut Context<Self>) {
        self.change_inbox_filter(|filter| filter.shown = shown, cx);
    }

    pub(crate) fn set_inbox_from(
        &mut self,
        from: Option<NotificationFrom>,
        cx: &mut Context<Self>,
    ) {
        self.change_inbox_filter(|filter| filter.from = from, cx);
    }

    pub(crate) fn toggle_inbox_important(&mut self, cx: &mut Context<Self>) {
        self.change_inbox_filter(|filter| filter.important = !filter.important, cx);
    }

    pub(crate) fn toggle_inbox_chip(&mut self, chip: Chip, cx: &mut Context<Self>) {
        self.change_inbox_filter(|filter| filter.toggle(chip), cx);
    }

    /// Every type again, as the Types menu's All types chooses.
    pub(crate) fn clear_inbox_chips(&mut self, cx: &mut Context<Self>) {
        self.change_inbox_filter(|filter| filter.chips.clear(), cx);
    }

    /// The empty state's Clear filters: every type from everyone again.
    pub(crate) fn clear_inbox_filters(&mut self, cx: &mut Context<Self>) {
        self.change_inbox_filter(
            |filter| {
                *filter = InboxFilter {
                    shown: filter.shown,
                    ..InboxFilter::default()
                }
            },
            cx,
        );
    }

    /// New filters list from their first page. Nothing of the old ones
    /// stays: rows read under them leave Unread, and the selection and the
    /// next page's cursor go, whichever read lands first.
    fn change_inbox_filter(
        &mut self,
        change: impl FnOnce(&mut InboxFilter),
        cx: &mut Context<Self>,
    ) {
        let before = self.inbox.filter.clone();
        change(&mut self.inbox.filter);
        if self.inbox.filter != before {
            self.inbox.rows.change_filters();
            self.inbox.selection.clear();
            self.inbox.preview = None;
            self.inbox.next = None;
            // Not read for these filters yet: reopening reads their first page.
            self.inbox.refreshed = None;
            self.inbox.scroll.scroll_to_item(0);
            self.read_inbox_page(PageRead::Start, cx);
        }
    }

    pub(crate) fn fold_inbox_day(&mut self, day: Day, cx: &mut Context<Self>) {
        if !self.inbox.folded.remove(&day) {
            self.inbox.folded.insert(day);
        }
        let order = self.inbox.order(&now());
        self.inbox.selection.retain(&order);
        self.preview_selection(false, cx);
        cx.notify();
    }

    pub(crate) fn show_more_inbox(&mut self, cx: &mut Context<Self>) {
        self.read_inbox_page(PageRead::More, cx);
    }
}

fn decision_link(identifier: &str, comment: Option<&str>) -> Option<String> {
    comment
        .and_then(|id| decisions::comment_link(identifier, id))
        .or_else(|| decisions::link(identifier))
}

fn document_link(document: &str, comment: Option<&str>) -> Option<String> {
    documents::link(document, comment).or_else(|| documents::link(document, None))
}

/// Shows `url` in the Space that answers `responder`; says `unavailable` when
/// none does.
fn open_elsewhere(
    (responder, unavailable): (MessageKey, &'static str),
    url: Option<String>,
    era: u64,
    cx: &mut Context<Issues>,
) -> bool {
    let url = url.filter(|_| contracts::navigation_target(crate::ID, responder, cx).is_some());
    let Some(url) = url else {
        cx.emit(DashboardEvent::Toast(Toast::info(unavailable)));
        return false;
    };
    cx.emit(DashboardEvent::Navigate(BoardNavigation {
        responder,
        url: url.into(),
        origin: Some(subspace_framework::dashboard::ReturnLocation {
            key: format!("inbox:{era}").into(),
            label: "Inbox".into(),
        }),
    }));
    true
}
