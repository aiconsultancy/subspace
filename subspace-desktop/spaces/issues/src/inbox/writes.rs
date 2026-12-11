//! The Inbox's writes: marking notifications read or unread, Mark read for
//! everything the filters match with its Undo, and following an issue.
//! Each shows at once where it can, and the counts are read again after.

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::notifications::SubscriptionChange;
use subspace_api_client::{Client, Error};
use subspace_framework::dashboard::{DashboardEvent, Toast};
use subspace_issues_core::inbox::Marked;

use crate::Issues;

// qual:allow(coupling, oi) reason: "The Inbox's writes change its rows at once, send the write off the UI thread and say in a toast what changed."
impl Issues {
    /// Marks `ids` read or unread here and on the service. A row read here
    /// stays listed in Unread until the filters change.
    pub(crate) fn mark_inbox(&mut self, ids: Vec<String>, read: bool, cx: &mut Context<Self>) {
        let ids: Vec<String> = ids
            .into_iter()
            .filter(|id| {
                self.inbox
                    .notification(id)
                    .is_some_and(|item| item.is_read != read)
            })
            .collect();
        let Some(hub) = self.inbox.hub().filter(|_| !ids.is_empty()) else {
            return;
        };
        self.inbox.rows.mark(&ids, read);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let sent = ids.clone();
            let written = cx
                .background_spawn(async move { hub.call(|client| mark_each(client, &sent, read)) })
                .await;
            _ = this.update(cx, |this, cx| {
                if let Err(error) = written {
                    this.inbox.rows.mark(&ids, !read);
                    cx.emit(DashboardEvent::Toast(Toast::error(error.to_string())));
                }
                this.read_inbox_counts(cx);
            });
        })
        .detach();
    }

    /// Mark N read: every unread notification the filters match, listed or
    /// not. The rows go from Unread at once and an Undo follows.
    pub(crate) fn mark_inbox_matching(&mut self, cx: &mut Context<Self>) {
        let Some(hub) = self.inbox.hub() else { return };
        let filter = self.inbox.filter.request();
        cx.spawn(async move |this, cx| {
            let written = cx
                .background_spawn(async move {
                    hub.call(|client| {
                        let ids = client.unread_notification_ids(&filter)?;
                        let count = client.mark_notifications_read(&filter)?;
                        Ok((ids, count))
                    })
                })
                .await;
            _ = this.update(cx, |this, cx| this.marked_matching(written, cx));
        })
        .detach();
    }

    fn marked_matching(
        &mut self,
        written: Result<(Vec<String>, u32), Error>,
        cx: &mut Context<Self>,
    ) {
        self.read_inbox_counts(cx);
        let (ids, count) = match written {
            Ok(written) => written,
            Err(error) => {
                cx.emit(DashboardEvent::Toast(Toast::error(error.to_string())));
                return;
            }
        };
        let unread_only = self.inbox.unread_only();
        let marked = self.inbox.rows.mark_all(ids, unread_only);
        self.inbox.selection.retain(&self.inbox.rows.ids());
        let weak = cx.weak_entity();
        let toast = Toast::info(format!("Marked {count} read.")).action("Undo", move |_, cx| {
            let marked = marked.clone();
            _ = weak.update(cx, |this, cx| this.undo_inbox_mark(marked, cx));
        });
        cx.emit(DashboardEvent::Toast(toast));
        cx.notify();
    }

    /// Undo of Mark N read: each notification it covered is unread again.
    fn undo_inbox_mark(&mut self, marked: Marked, cx: &mut Context<Self>) {
        let Some(hub) = self.inbox.hub() else { return };
        let ids = marked.ids().to_vec();
        self.inbox.rows.undo(marked);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let written = cx
                .background_spawn(async move { hub.call(|client| mark_each(client, &ids, false)) })
                .await;
            _ = this.update(cx, |this, cx| {
                if let Err(error) = written {
                    cx.emit(DashboardEvent::Toast(Toast::error(error.to_string())));
                }
                this.read_inbox_counts(cx);
            });
        })
        .detach();
    }

    /// Follows the issue, or stops following it. Mentions and assignments
    /// reach the person either way, so stopping says so and offers Undo.
    pub(crate) fn set_inbox_following(
        &mut self,
        issue_id: String,
        follow: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(hub) = self.inbox.hub() else { return };
        cx.spawn(async move |this, cx| {
            let reference = issue_id.clone();
            let written = cx
                .background_spawn(async move {
                    hub.call(|client| client.set_issue_subscription(&reference, follow))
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
        let reference = self.inbox_issue_reference(issue_id);
        cx.emit(DashboardEvent::Toast(following_toast(
            issue_id, &reference, follows, cx,
        )));
        cx.notify();
    }

    /// The issue's identifier, once its record is read, else its id.
    fn inbox_issue_reference(&self, issue_id: &str) -> String {
        let target = super::Target::Issue(issue_id.to_owned());
        self.inbox
            .records
            .get(&target)
            .and_then(super::Record::identifier)
            .unwrap_or(issue_id)
            .to_owned()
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
        _ = weak.update(cx, |this, cx| this.set_inbox_following(issue_id, true, cx));
    })
}

fn mark_each(client: &Client, ids: &[String], read: bool) -> Result<(), Error> {
    for id in ids {
        client.mark_notification(id, read)?;
    }
    Ok(())
}
