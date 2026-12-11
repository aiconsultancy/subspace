//! Timing for live updates: coalesced refreshes, with the stream's
//! reconnect backoff from [`crate::live::Backoff`]. Pure, so tests can drive
//! it with their own clock.
use super::flight::ReadKey;
pub(crate) use crate::live::{Backoff, STABLE};
use std::time::{Duration, Instant};

/// Hints arriving together are applied together.
pub(crate) const COALESCE: Duration = Duration::from_millis(300);
/// The open issue reads at most this often from hints; one recheck reads
/// its detail, activity, pull request and media heads.
pub(crate) const ISSUE_SPACING: Duration = if cfg!(test) {
    Duration::from_millis(600)
} else {
    Duration::from_secs(2)
};
/// The list head reads at most this often from hints.
pub(crate) const LIST_SPACING: Duration = if cfg!(test) {
    Duration::from_millis(900)
} else {
    Duration::from_secs(3)
};
/// Without the stream, the open issue reads again this often while shown.
pub(crate) const POLL: Duration = if cfg!(test) {
    Duration::from_millis(300)
} else {
    Duration::from_secs(30)
};
/// A stream must confirm it is ready within this time. Tests hold a
/// connected stream before sending `ready` while they check what the hub
/// does meanwhile, so they get the same limit: a shorter one dropped the
/// stream under them on a busy machine.
pub(crate) const READY_TIMEOUT: Duration = Duration::from_secs(15);

/// One refresh target: waits `COALESCE` after its first hint and at least
/// `spacing` after its last read.
#[derive(Debug)]
pub(crate) struct Due {
    spacing: Duration,
    first: Option<(ReadKey, Instant)>,
    last: Option<Instant>,
}

impl Due {
    pub(crate) fn new(spacing: Duration) -> Self {
        Self {
            spacing,
            first: None,
            last: None,
        }
    }

    pub(crate) fn note(&mut self, key: ReadKey, now: Instant) {
        if self.first.is_none_or(|(held, _)| held != key) {
            self.first = Some((key, now));
        }
    }

    /// Whether a noted refresh is still waiting to be taken.
    #[cfg(test)]
    pub(crate) fn waiting(&self) -> bool {
        self.first.is_some()
    }

    pub(crate) fn take(&mut self, key: ReadKey, now: Instant) -> bool {
        let Some((held, first)) = self.first else {
            return false;
        };
        if held != key {
            self.first = None;
            return false;
        }
        let waited = now.saturating_duration_since(first) >= COALESCE;
        let spaced = self
            .last
            .is_none_or(|last| now.saturating_duration_since(last) >= self.spacing);
        if waited && spaced {
            self.first = None;
            self.last = Some(now);
        }
        waited && spaced
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn due_coalesces_then_spaces_reads() {
        let start = Instant::now();
        let mut due = Due::new(ISSUE_SPACING);
        let key = (crate::hub::ScopeGeneration::default(), 1);
        assert!(!due.take(key, start));
        due.note(key, start);
        due.note(key, start + Duration::from_millis(200));
        assert!(!due.take(key, start + Duration::from_millis(299)));
        assert!(due.take(key, start + COALESCE));
        assert!(!due.take(key, start + COALESCE));
        due.note(key, start + Duration::from_millis(400));
        assert!(!due.take(key, start + COALESCE + ISSUE_SPACING / 2));
        assert!(due.take(key, start + COALESCE + ISSUE_SPACING));
    }

    #[test]
    fn a_pending_refresh_is_retired_with_its_view_revision() {
        let now = Instant::now();
        let current = (crate::hub::ScopeGeneration::default(), 1);
        let next = (current.0, 2);
        let mut due = Due::new(ISSUE_SPACING);
        due.note(current, now);
        assert!(!due.take(next, now + COALESCE));
        due.note(next, now);
        assert!(due.take(next, now + COALESCE));
    }
}
