//! One automatic retry for a native session that becomes usable after startup.

use super::{Hub, HubStatus, ReadError, ReadPriority, Shared, State, Task, lock};

impl ReadError {
    pub(super) fn transient(&self) -> bool {
        use ureq::http::StatusCode;

        match self {
            Self::Network => true,
            Self::Response {
                status: Some(status),
            } => StatusCode::from_u16(*status).is_ok_and(|code| {
                code.is_server_error()
                    || matches!(
                        code,
                        StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS
                    )
            }),
            _ => false,
        }
    }
}

impl Hub {
    /// Resume the initial connection once `ready` says the native account is
    /// usable. A host without GPUI passes its own readiness check; the
    /// desktop's `reconnect_when_account_ready` passes GPUI's.
    ///
    /// A signal that arrives while startup is still running is held until
    /// bootstrap settles, so a one-shot readiness callback is not lost.
    pub fn reconnect_when(&self, ready: impl FnOnce() -> bool) {
        let retry_available = lock(&self.0.state).initial_access_retry;
        if !retry_available {
            return;
        }
        // The callback may read the hub (for example its snapshot), so run it
        // without holding the state lock and recheck the flag after taking it.
        if !ready() {
            return;
        }
        let mut state = lock(&self.0.state);
        if !state.initial_access_retry {
            return;
        }
        if state.snapshot.status == HubStatus::Error(ReadError::SignInNeeded) {
            state.initial_access_ready = false;
            state.initial_access_retry = false;
            state.snapshot.status = HubStatus::Loading;
            state.changed();
            self.0
                .enqueue(&mut state, Task::Bootstrap, ReadPriority::Visible);
        } else {
            // The retry is still available, so the hub has never reached
            // Ready; holding the signal for the next bootstrap is safe.
            state.initial_access_ready = true;
        }
    }
}

impl Shared {
    /// Recover a catalogue retired while the service was unreachable. The
    /// live poll supplies the retry interval, and Loading fences overlap.
    pub(super) fn retry_catalogue(&self, state: &mut State) -> bool {
        if state.snapshot.me.is_some()
            || !matches!(
                &state.snapshot.status,
                HubStatus::Error(error) if error.transient()
            )
        {
            return false;
        }
        state.snapshot.status = HubStatus::Loading;
        state.changed();
        self.enqueue(state, Task::Bootstrap, ReadPriority::Visible);
        true
    }
}
