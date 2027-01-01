//! A missing stream can mean a subscribed project was archived elsewhere.
use super::{ReadPriority, Shared, Task, lock};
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
}

#[derive(Default)]
pub(in crate::hub) struct ProjectRefresh {
    revision: u64,
    pending: Option<Reason>,
    /// A stream opened while a read was out, which may have been answered
    /// before the access last changed. One more read follows it.
    opened: bool,
    /// When a missing project was last looked for.
    last: Option<Instant>,
}

impl ProjectRefresh {
    fn begin(&mut self, now: Instant, reason: Reason) -> Option<u64> {
        if self.pending.is_some() {
            self.opened |= reason == Reason::Opened;
            return None;
        }
        if reason == Reason::Missing
            && self
                .last
                .is_some_and(|last| now.saturating_duration_since(last) < COOLDOWN)
        {
            return None;
        }
        self.pending = Some(reason);
        Some(self.revision)
    }

    pub(in crate::hub) fn finish(&mut self, revision: u64, now: Instant) -> bool {
        if self.pending.take() == Some(Reason::Missing) {
            self.last = Some(now);
        }
        self.revision == revision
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
            Reason::Missing => true,
            Reason::Clock => me.supports_access_recheck(),
            Reason::Opened => shared.client.service() == crate::Backend::Subspace,
        })
    {
        enqueue(&shared, &mut state, reason);
    }
}

fn enqueue(shared: &Shared, state: &mut crate::hub::State, reason: Reason) {
    if let Some(revision) = state.project_refresh.begin(Instant::now(), reason) {
        let task = match reason {
            Reason::Opened => Task::RecheckAccess(revision),
            Reason::Missing | Reason::Clock => Task::RefreshProjects(revision),
        };
        shared.enqueue(state, task, ReadPriority::LaterPage);
    }
}

/// After a read of the catalogue: reads the access for a stream that opened
/// while it was out. An account that is gone has taken its request with it.
pub(in crate::hub) fn read_ended(shared: &Shared) {
    let mut state = lock(&shared.state);
    if std::mem::take(&mut state.project_refresh.opened) {
        enqueue(shared, &mut state, Reason::Opened);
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
        assert!(!refresh.opened, "the next look at the clock will do");
        assert_eq!(refresh.begin(start + COOLDOWN, Reason::Opened), None);
        assert!(refresh.opened, "the read on its way may be too old");
        refresh.replaced();
        let done = start + COOLDOWN;
        assert!(!refresh.finish(revision, done));
        assert_eq!(
            refresh.begin(done + COOLDOWN - Duration::from_millis(1), Reason::Missing),
            None
        );
        assert_ne!(refresh.begin(done, Reason::Opened), Some(revision));
    }
}
