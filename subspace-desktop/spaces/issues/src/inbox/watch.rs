//! The Inbox's own watch, which runs whether Issues shows or not: it
//! attaches a hub that started or changed, starts again from nothing when
//! access changes, follows update-stream hints and every few minutes reads
//! the counts, and the list while it shows, across every project.

use std::time::{Duration, Instant};

use gpui_kit::{Context, Task};
use subspace_api_client::hub::Hub;

use super::PageRead;
use crate::Issues;
use crate::link::{self, Link};

/// How often the watch looks, so the title bar's badge follows changes made
/// elsewhere while Issues is hidden.
const WATCH: Duration = Duration::from_secs(5);
/// How often the Inbox reads again on its own. The update stream follows
/// the Issues project scope while the Inbox covers every project.
const RECONCILE: Duration = Duration::from_secs(180);

/// Looks every few seconds for as long as the board lives.
pub(super) fn start(cx: &mut Context<Issues>) -> Task<()> {
    cx.spawn(async move |this, cx| {
        loop {
            cx.background_executor().timer(WATCH).await;
            if this.update(cx, Issues::watch_inbox).is_err() {
                return;
            }
        }
    })
}

// qual:allow(coupling, oi) reason: "The Inbox's watch attaches the board's hub to the Inbox and reads with it on the board's behalf."
impl Issues {
    /// One look: the hub, its scope, its hints and the schedule.
    pub(crate) fn watch_inbox(&mut self, cx: &mut Context<Self>) {
        self.attach_inbox(link::current(cx), cx);
        self.follow_inbox_scope(cx);
        self.follow_inbox_hints(cx);
        self.reconcile_inbox(cx);
    }

    /// A hub that started or changed since the last look: the Inbox starts
    /// from nothing with it and reads its counts.
    pub(crate) fn attach_inbox(&mut self, link: Option<Link>, cx: &mut Context<Self>) {
        let id = link.as_ref().map(|link| link.id);
        if id == self.inbox.hub_id {
            return;
        }
        self.inbox.hub_id = id;
        self.inbox.hub = link.map(|link| link.hub);
        self.inbox.epoch = self.inbox.hub.as_ref().map(Hub::scope_epoch);
        self.reset_inbox(cx);
    }

    /// Access changed: what was read under the old scope goes.
    fn follow_inbox_scope(&mut self, cx: &mut Context<Self>) {
        let epoch = self.inbox.hub.as_ref().map(Hub::scope_epoch);
        if epoch != self.inbox.epoch {
            self.inbox.epoch = epoch;
            self.reset_inbox(cx);
        }
    }

    /// Reads the counts again, and the list while it shows, when the update
    /// stream has hinted at a change since the last look.
    fn follow_inbox_hints(&mut self, cx: &mut Context<Self>) {
        let Some(hints) = self.inbox.hub.as_ref().map(Hub::hints) else {
            return;
        };
        let seen = self.inbox.hints.replace(hints);
        if seen.is_some_and(|seen| seen != hints) {
            self.follow_inbox(cx);
        }
    }

    /// Every few minutes the counts, and the list while it shows, are read
    /// again, for changes in projects the update stream does not follow.
    fn reconcile_inbox(&mut self, cx: &mut Context<Self>) {
        if self
            .inbox
            .reconciled
            .is_some_and(|at| at.elapsed() < RECONCILE)
        {
            return;
        }
        self.follow_inbox(cx);
    }

    /// Activation reads the counts again, and the listed rows while the
    /// Inbox shows, keeping what shows until the reply. The schedule's next
    /// read counts from here.
    pub(crate) fn follow_inbox(&mut self, cx: &mut Context<Self>) {
        self.inbox.reconciled = Some(Instant::now());
        self.read_inbox_counts(cx);
        if self.inbox.visible {
            self.read_inbox_page(PageRead::Follow, cx);
        }
    }
}
