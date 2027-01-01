//! The Inbox's writes: marking notifications read or unread, Mark read for
//! everything the filters match with its Undo, and following an issue.
//! Each shows at once where it can, and the counts are read again after.
//! Marks go to the service one after another, so two marks of the same
//! notification land in the order they were made.

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::notifications::SubscriptionChange;
use subspace_api_client::{Client, Error};
use subspace_framework::dashboard::{DashboardEvent, Toast};
use subspace_issues_core::inbox::{InboxFilter, Marked};

use super::PageRead;
use crate::Issues;

/// What the Undo of a Mark read for every match needs: what the mark
/// changed, and the list it changed, so rows go back only into that list.
/// The era names the hub and scope, which a new sign-in or an access change
/// replaces, and the Undo with them.
#[derive(Clone)]
struct Undo {
    marked: Marked,
    filter: InboxFilter,
    era: u64,
}

/// Which notifications a run of single marks wrote before any error.
struct Written {
    ids: Vec<String>,
    error: Option<Error>,
}

// qual:allow(coupling, oi) reason: "The Inbox's writes change its rows at once, send the write off the UI thread and say in a toast what changed."
impl Issues {
    /// Marks `ids` read or unread here and on the service. A row read here
    /// stays listed in Unread until the filters change. Rows the service
    /// did not take go back as they were. A list read that may predate the
    /// mark keeps it.
    pub(crate) fn mark_inbox(&mut self, ids: Vec<String>, read: bool, cx: &mut Context<Self>) {
        let inbox = &self.inbox;
        let changes = |id: &String| {
            inbox
                .notification(id)
                .is_some_and(|item| item.is_read != read)
        };
        let ids: Vec<String> = ids.into_iter().filter(changes).collect();
        if ids.is_empty() || self.inbox.hub().is_none() {
            return;
        }
        self.inbox.rows.mark(&ids, read);
        self.inbox.rows.hold(&ids);
        cx.notify();
        let era = self.inbox.era();
        let sent = ids.clone();
        self.queue_write(
            move |client| Ok(mark_each(client, &sent, read)),
            move |this, written, cx| {
                let written = written.unwrap_or_else(Written::nothing);
                if this.inbox.current(era) {
                    let unwritten: Vec<String> = ids
                        .iter()
                        .filter(|id| !written.ids.contains(id))
                        .cloned()
                        .collect();
                    this.inbox.rows.mark(&unwritten, !read);
                    this.inbox.rows.landed(&ids);
                }
                this.inbox_written(written.error, cx);
            },
            cx,
        );
    }

    /// Mark N read: every unread notification the filters match, listed or
    /// not. The rows go from Unread at once and an Undo follows.
    pub(crate) fn mark_inbox_matching(&mut self, cx: &mut Context<Self>) {
        let filter = self.inbox.filter.request();
        let era = self.inbox.era();
        self.queue_write(
            move |client| {
                let ids = client.unread_notification_ids(&filter)?;
                let count = client.mark_notifications_read(&filter)?;
                Ok((ids, count))
            },
            move |this, written, cx| this.marked_matching(era, written, cx),
            cx,
        );
    }

    /// The mark landed. An Inbox that started again meanwhile, as after a
    /// new sign-in, only hears the count: its rows are not the mark's.
    fn marked_matching(
        &mut self,
        era: u64,
        written: Result<(Vec<String>, u32), Error>,
        cx: &mut Context<Self>,
    ) {
        self.read_inbox_counts(cx);
        let (ids, count) = match written {
            Ok(written) if self.inbox.current(era) => written,
            Ok((_, count)) => {
                let toast = Toast::info(format!("Marked {count} read."));
                return cx.emit(DashboardEvent::Toast(toast));
            }
            Err(error) => {
                cx.emit(DashboardEvent::Toast(Toast::error(error.to_string())));
                return;
            }
        };
        let listed = ids.len();
        let unread_only = self.inbox.unread_only();
        // A list read asked for before the mark landed may predate it.
        self.inbox.rows.hold(&ids);
        self.inbox.rows.landed(&ids);
        let undo = Undo {
            marked: self.inbox.rows.mark_all(ids, unread_only),
            filter: self.inbox.filter.clone(),
            era: self.inbox.era(),
        };
        self.inbox.selection.retain(&self.inbox.rows.ids());
        let arrived = usize::try_from(count)
            .unwrap_or(usize::MAX)
            .saturating_sub(listed);
        if arrived > 0 {
            self.read_inbox_page(PageRead::Follow, cx);
        }
        cx.emit(DashboardEvent::Toast(marked_toast(
            count, arrived, undo, cx,
        )));
        cx.notify();
    }

    /// Undo of Mark N read: each notification it covered is unread again.
    /// Its rows come back here only into the list they left; otherwise the
    /// list is read again once the service has them. After a new sign-in or
    /// an access change there is nothing to undo.
    fn undo_inbox_mark(&mut self, undo: Undo, cx: &mut Context<Self>) {
        if !self.inbox.current(undo.era) {
            let toast = Toast::info("Nothing was undone: the Inbox started again since.");
            return cx.emit(DashboardEvent::Toast(toast));
        }
        let ids = undo.marked.ids().to_vec();
        let here = undo.filter == self.inbox.filter;
        if here {
            self.inbox.rows.undo(undo.marked);
            self.inbox.rows.hold(&ids);
            cx.notify();
        }
        let sent = ids.clone();
        self.queue_write(
            move |client| Ok(mark_each(client, &sent, false)),
            move |this, written, cx| {
                let written = written.unwrap_or_else(Written::nothing);
                if here && this.inbox.current(undo.era) {
                    this.inbox.rows.landed(&ids);
                }
                this.inbox_written(written.error, cx);
                this.read_inbox_page(PageRead::Follow, cx);
            },
            cx,
        );
    }

    /// Sends `write` after every write before it, then hands its outcome to
    /// `done`. A write that started finishes even if the Inbox starts again.
    fn queue_write<T: Send + 'static>(
        &mut self,
        write: impl FnOnce(&Client) -> Result<T, Error> + Send + 'static,
        done: impl FnOnce(&mut Self, Result<T, Error>, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let Some(hub) = self.inbox.hub() else { return };
        let before = self.inbox.lane.take();
        self.inbox.lane = Some(cx.spawn(async move |this, cx| {
            if let Some(before) = before {
                before.await;
            }
            let written = cx.background_spawn(async move { hub.call(write) }).await;
            _ = this.update(cx, |this, cx| done(this, written, cx));
        }));
    }

    /// After a mark: says what failed, and reads the counts again.
    fn inbox_written(&mut self, error: Option<Error>, cx: &mut Context<Self>) {
        if let Some(error) = error {
            cx.emit(DashboardEvent::Toast(Toast::error(error.to_string())));
        }
        self.read_inbox_counts(cx);
    }

    /// Follows the issue, or stops following it: whichever it is not by now,
    /// if `follow` does not say. Mentions and assignments reach the person
    /// either way, so stopping says so and offers Undo.
    pub(crate) fn set_inbox_following(
        &mut self,
        issue_id: String,
        follow: Option<bool>,
        cx: &mut Context<Self>,
    ) {
        let Some(hub) = self.inbox.hub() else { return };
        cx.spawn(async move |this, cx| {
            let reference = issue_id.clone();
            let written = cx
                .background_spawn(async move {
                    hub.call(|client| {
                        let follow = match follow {
                            Some(follow) => follow,
                            None => !client
                                .issue(&reference)?
                                .subscription
                                .is_some_and(|now| now.subscribed),
                        };
                        client.set_issue_subscription(&reference, follow)
                    })
                })
                .await;
            _ = this.update(cx, |this, cx| this.following_set(&issue_id, written, cx));
        })
        .detach();
    }

    fn following_set(
        &mut self,
        issue_id: &str,
        written: Result<SubscriptionChange, Error>,
        cx: &mut Context<Self>,
    ) {
        let change = match written {
            Ok(change) => change,
            Err(error) => {
                cx.emit(DashboardEvent::Toast(Toast::error(error.to_string())));
                return;
            }
        };
        let follows = change.subscription.subscribed;
        self.inbox
            .records
            .set_following(issue_id, change.subscription);
        let reference = self.inbox.issue_reference(issue_id).unwrap_or(issue_id);
        cx.emit(DashboardEvent::Toast(following_toast(
            issue_id, reference, follows, cx,
        )));
        cx.notify();
    }
}

fn following_toast(issue_id: &str, reference: &str, follows: bool, cx: &Context<Issues>) -> Toast {
    if follows {
        return Toast::info(format!("Following {reference}."));
    }
    let weak = cx.weak_entity();
    let issue_id = issue_id.to_owned();
    Toast::info(format!(
        "Unfollowed {reference}. Mentions and assignments still reach you."
    ))
    .action("Undo", move |_, cx| {
        let issue_id = issue_id.clone();
        _ = weak.update(cx, |this, cx| {
            this.set_inbox_following(issue_id, Some(true), cx)
        });
    })
}

/// Says how many were marked, and how many of them Undo leaves read when
/// more matched than were found unread before the mark.
fn marked_toast(count: u32, arrived: usize, undo: Undo, cx: &Context<Issues>) -> Toast {
    let text = if arrived == 0 {
        format!("Marked {count} read.")
    } else {
        format!("Marked {count} read. {arrived} arrived as it ran, and Undo leaves them read.")
    };
    let weak = cx.weak_entity();
    Toast::info(text).action("Undo", move |_, cx| {
        let undo = undo.clone();
        _ = weak.update(cx, |this, cx| this.undo_inbox_mark(undo, cx));
    })
}

impl Written {
    /// Nothing was written, for the reason given.
    fn nothing(error: Error) -> Self {
        Self {
            ids: Vec::new(),
            error: Some(error),
        }
    }
}

/// Marks each notification in turn, stopping at the first that fails.
/// Blocking: call it off the UI thread.
fn mark_each(client: &Client, ids: &[String], read: bool) -> Written {
    let mut written = Vec::new();
    for id in ids {
        if let Err(error) = client.mark_notification(id, read) {
            return Written {
                ids: written,
                error: Some(error),
            };
        }
        written.push(id.clone());
    }
    Written {
        ids: written,
        error: None,
    }
}
