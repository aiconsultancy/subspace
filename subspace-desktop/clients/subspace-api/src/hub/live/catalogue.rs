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
    /// When a missing project was last looked for.
    last: Option<Instant>,
}

impl ProjectRefresh {
    fn begin(&mut self, now: Instant, reason: Reason) -> Option<u64> {
        if self.pending.is_some()
            || reason == Reason::Missing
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
        && let Some(revision) = state.project_refresh.begin(Instant::now(), reason)
    {
        let task = match reason {
            Reason::Opened => Task::RecheckAccess(revision),
            Reason::Missing | Reason::Clock => Task::RefreshProjects(revision),
        };
        shared.enqueue(&mut state, task, ReadPriority::LaterPage);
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
        assert_eq!(refresh.begin(start + COOLDOWN, Reason::Opened), None);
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
