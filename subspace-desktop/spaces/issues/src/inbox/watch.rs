//! The Inbox's own watch, which runs whether Issues shows or not: it
//! attaches a hub that started or changed, starts again from nothing when
//! access changes, follows update-stream hints and, while automatic refresh
//! is on, every few minutes reads the counts, and the list while it shows,
//! across every project.

use std::time::{Duration, Instant};

use gpui_kit::{Context, Task};
use subspace_api_client::hub::{Hub, ScopeGeneration};
use subspace_framework::dashboard::refresh;

use super::PageRead;
use crate::Issues;
use crate::link::{self, Link};

/// How often the watch looks, so the title bar's badge follows changes made
/// elsewhere while Issues is hidden.
const WATCH: Duration = Duration::from_secs(5);
/// How often the Inbox reads again on its own, unless a saved interval
/// says otherwise. The update stream follows the Issues project scope while
/// the Inbox covers every project.
const RECONCILE: Duration = Duration::from_secs(180);

/// What the Inbox reads under: the hub's scope generation, which moves when
/// what the account may see changes, its scope epoch, which NETT's update
/// stream also moves whenever it ends, and whether the service has an inbox.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Scope {
    pub(super) generation: ScopeGeneration,
    epoch: u64,
    serves: bool,
}

impl Scope {
    fn of(hub: &Hub) -> Self {
        Self {
            generation: hub.generation(),
            epoch: hub.scope_epoch(),
            serves: subspace_api_client::capabilities().notifications,
        }
    }
}

/// What a move of the scope asks of the Inbox.
#[derive(Debug, PartialEq, Eq)]
enum ScopeMove {
    Same,
    /// The epoch moved alone: the rows read again in place.
    Reread,
    /// Access or the service's inbox changed: the Inbox starts from nothing.
    Reset,
}

/// A network blip or a sleep ends NETT's update stream, which moves the
/// epoch; the loaded pages, selection, records and Undo stay through it.
fn scope_move(before: Option<Scope>, after: Option<Scope>) -> ScopeMove {
    match (before, after) {
        (Some(before), Some(after))
            if before.generation == after.generation && before.serves == after.serves =>
        {
            if before.epoch == after.epoch {
                ScopeMove::Same
            } else {
                ScopeMove::Reread
            }
        }
        (None, None) => ScopeMove::Same,
        _ => ScopeMove::Reset,
    }
}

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
        self.inbox.scope = self.inbox.hub.as_ref().map(Scope::of);
        self.reset_inbox(cx);
    }

    /// Access changed: what was read under the old scope goes. A scope
    /// epoch that moved alone reads the rows and their records again in
    /// place.
    fn follow_inbox_scope(&mut self, cx: &mut Context<Self>) {
        let scope = self.inbox.hub.as_ref().map(Scope::of);
        let before = std::mem::replace(&mut self.inbox.scope, scope);
        match scope_move(before, scope) {
            ScopeMove::Same => {}
            ScopeMove::Reread => {
                // Records may have changed while the stream was down too.
                self.inbox.records.expire_all();
                self.follow_inbox(cx);
            }
            ScopeMove::Reset => self.reset_inbox(cx),
        }
    }

    /// Reads the counts again, and the list while it shows, when the update
    /// stream has hinted at a change since the last look.
    fn follow_inbox_hints(&mut self, cx: &mut Context<Self>) {
        let Some(hints) = self.inbox.hub.as_ref().map(Hub::inbox_hints) else {
            return;
        };
        let seen = self.inbox.hints.replace(hints);
        if seen.is_some_and(|seen| seen != hints) {
            self.follow_inbox(cx);
        }
    }

    /// Every few minutes the counts, and the list while it shows, are read
    /// again, for changes in projects the update stream does not follow.
    /// Only while automatic refresh is on: Reload, activation, a new hub and
    /// the Inbox's own writes read whatever it says.
    fn reconcile_inbox(&mut self, cx: &mut Context<Self>) {
        let every = refresh::interval(crate::ID, RECONCILE, cx);
        let recent = self.inbox.reconciled.is_some_and(|at| at.elapsed() < every);
        if recent || !refresh::enabled(crate::ID, cx) {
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
        if matches!(self.pane, crate::navigator::Pane::Inbox) {
            self.read_inbox_page(PageRead::Follow, cx);
        }
    }
}

/// As if the Inbox last read on its own schedule longer ago than the
/// schedule's interval.
#[cfg(test)]
impl Issues {
    pub(crate) fn overdue_inbox_reconcile(&mut self) {
        self.inbox.reconciled = Instant::now().checked_sub(RECONCILE + WATCH);
    }
}

#[cfg(test)]
mod tests {
    use subspace_api_client::hub::ScopeGeneration;

    use super::{Scope, ScopeMove, scope_move};

    fn scope(generation: u64, epoch: u64, serves: bool) -> Option<Scope> {
        Some(Scope {
            generation: ScopeGeneration::for_test(generation),
            epoch,
            serves,
        })
    }

    #[test]
    fn an_epoch_that_moved_alone_reads_again_in_place() {
        assert_eq!(
            scope_move(scope(1, 4, true), scope(1, 4, true)),
            ScopeMove::Same
        );
        assert_eq!(scope_move(None, None), ScopeMove::Same);
        assert_eq!(
            scope_move(scope(1, 4, true), scope(1, 5, true)),
            ScopeMove::Reread,
            "NETT's stream ended and came back"
        );
    }

    #[test]
    fn new_access_or_a_change_in_the_inbox_starts_again() {
        let before = scope(1, 4, true);
        assert_eq!(
            scope_move(before, scope(2, 5, true)),
            ScopeMove::Reset,
            "access"
        );
        assert_eq!(
            scope_move(before, scope(2, 4, true)),
            ScopeMove::Reset,
            "a stop"
        );
        assert_eq!(
            scope_move(before, scope(1, 5, false)),
            ScopeMove::Reset,
            "no inbox"
        );
        assert_eq!(
            scope_move(scope(1, 4, false), scope(1, 4, true)),
            ScopeMove::Reset
        );
        assert_eq!(scope_move(None, before), ScopeMove::Reset);
        assert_eq!(scope_move(before, None), ScopeMove::Reset);
    }
}
