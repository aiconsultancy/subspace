//! A missing stream can mean a subscribed project was archived elsewhere.
use super::{ReadPriority, Shared, Task, lock, pace::Backoff};
use std::{
    sync::Weak,
    time::{Duration, Instant},
};

const COOLDOWN: Duration = Duration::from_secs(60);

/// Why the catalogue is read again.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Reason {
    /// A project that the stream follows is gone.
    Missing,
    /// No stream tells of a change. A server whose profile names no roles
    /// has none to check.
    Clock,
    /// A stream opened, perhaps to a newer server than the one whose profile
    /// is held.
    Opened,
    /// The last read failed for a moment, with nothing known to have changed.
    Failed,
    /// A project was added, moved or archived for somebody who sees them all.
    Directory,
}

#[derive(Default)]
pub(in crate::hub) struct ProjectRefresh {
    revision: u64,
    pending: Option<Reason>,
    /// A stream opened while a read was out, which may have been answered
    /// before the access last changed, or the projects did. One more read
    /// follows it. That of the access finds other projects as well.
    next: Option<Reason>,
    /// When a missing project was last looked for.
    last: Option<Instant>,
    /// When to read again after a read that failed for a moment. Whichever
    /// read starts next takes its place.
    retry: Option<Instant>,
    /// Between retries in a row.
    backoff: Backoff,
}

impl ProjectRefresh {
    fn begin(&mut self, now: Instant, reason: Reason) -> Option<u64> {
        if self.pending.is_some() {
            if reason == Reason::Opened || reason == Reason::Directory && self.next.is_none() {
                self.next = Some(reason);
            }
            return None;
        }
        if reason == Reason::Missing
            && self
                .last
                .is_some_and(|last| now.saturating_duration_since(last) < COOLDOWN)
        {
            return None;
        }
        if reason != Reason::Failed {
            self.backoff.reset();
        }
        self.pending = Some(reason);
        self.retry = None;
        Some(self.revision)
    }

    pub(in crate::hub) fn finish(&mut self, revision: u64, now: Instant) -> bool {
        if self.pending.take() == Some(Reason::Missing) {
            self.last = Some(now);
        }
        self.revision == revision
    }

    /// The access could not be read.
    pub(in crate::hub) fn failed(&mut self, now: Instant) {
        self.retry = Some(now + self.backoff.next(rand::random_range(0.0..=1.0)));
    }

    /// Whether a read that failed is still to be tried again.
    #[cfg(test)]
    pub(in crate::hub) fn owed(&self) -> bool {
        self.retry.is_some()
    }

    pub(super) fn retry_due(&self, now: Instant) -> bool {
        self.retry.is_some_and(|at| now >= at)
    }

    /// Whether only the list of projects is read, and not the access.
    pub(in crate::hub) fn of_directory(&self) -> bool {
        self.pending == Some(Reason::Directory)
    }

    pub(in crate::hub) fn replaced(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }
}

pub(super) fn request(
    weak: &Weak<Shared>,
    generation: crate::hub::ScopeGeneration,
    reason: Reason,
) {
    let Some(shared) = weak.upgrade() else {
        return;
    };
    let mut state = lock(&shared.state);
    if state.current(generation)
        && state.snapshot.me.as_ref().is_some_and(|me| match reason {
            Reason::Missing | Reason::Directory => true,
            Reason::Clock => {
                state.snapshot.live != super::LiveStatus::Live && me.supports_access_recheck()
            }
            Reason::Opened | Reason::Failed => shared.client.service() == crate::Backend::Subspace,
        })
    {
        enqueue(&shared, &mut state, reason);
    }
}

fn enqueue(shared: &Shared, state: &mut crate::hub::State, reason: Reason) {
    if let Some(revision) = state.project_refresh.begin(Instant::now(), reason) {
        let task = match reason {
            Reason::Opened | Reason::Failed => Task::RecheckAccess(revision),
            Reason::Missing | Reason::Clock | Reason::Directory => Task::RefreshProjects(revision),
        };
        shared.enqueue(state, task, ReadPriority::LaterPage);
    }
}

/// After a read of the catalogue: the one that was asked for while it was out.
/// An account that is gone has taken its request with it.
pub(in crate::hub) fn read_ended(shared: &Shared) {
    let mut state = lock(&shared.state);
    if let Some(reason) = state.project_refresh.next.take() {
        enqueue(shared, &mut state, reason);
    }
}

#[cfg(test)]
mod tests {
    use super::{COOLDOWN, ProjectRefresh, Reason};
    use std::time::{Duration, Instant};

    #[test]
    fn catalogue_recovery_has_one_read_at_a_time_and_cools_down_even_after_a_stale_read() {
        let mut refresh = ProjectRefresh::default();
        let start = Instant::now();
        let revision = refresh.begin(start, Reason::Missing).unwrap();
        assert_eq!(refresh.begin(start + COOLDOWN, Reason::Clock), None);
        assert!(refresh.next.is_none(), "the next look at the clock will do");
        assert_eq!(refresh.begin(start + COOLDOWN, Reason::Opened), None);
        assert!(
            refresh.next == Some(Reason::Opened),
            "the read on its way may be too old"
        );
        refresh.replaced();
        let done = start + COOLDOWN;
        assert!(!refresh.finish(revision, done));
        assert_eq!(
            refresh.begin(done + COOLDOWN - Duration::from_millis(1), Reason::Missing),
            None
        );
        assert_ne!(refresh.begin(done, Reason::Opened), Some(revision));
    }

    #[test]
    fn a_failed_read_is_tried_again_ever_later_until_another_reason_starts_anew() {
        let mut refresh = ProjectRefresh::default();
        let now = Instant::now();
        let mut fails_after = |reason| {
            let revision = refresh.begin(now, reason).unwrap();
            assert!(!refresh.retry_due(now + COOLDOWN), "it is being read");
            refresh.finish(revision, now);
            refresh.failed(now);
            let due = |seconds| refresh.retry_due(now + Duration::from_secs(seconds));
            (1..60).find(|seconds| due(*seconds)).unwrap()
        };
        assert_eq!(fails_after(Reason::Opened), 2);
        assert_eq!(fails_after(Reason::Failed), 2);
        assert!((3..=4).contains(&fails_after(Reason::Failed)));
        assert!((6..=8).contains(&fails_after(Reason::Failed)));
        assert_eq!(fails_after(Reason::Opened), 2);
    }
}
