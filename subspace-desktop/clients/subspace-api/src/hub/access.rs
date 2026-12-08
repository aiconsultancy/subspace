//! One automatic retry for a native session that becomes usable after startup.

#[cfg(feature = "gpui")]
use gpui_kit::App;

use super::{Hub, HubStatus, ReadError, ReadPriority, Shared, State, Task, lock};
#[cfg(feature = "gpui")]
use crate::{NativeLease, native};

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
    #[cfg(feature = "gpui")]
    /// Resume the initial connection once this hub's native account is usable.
    pub fn reconnect_when_account_ready(&self, cx: &App) {
        if let Some(NativeLease(lease)) = self.0.client.native_lease {
            self.retry_initial_access(|| native::ready(cx, lease));
        }
    }

    #[cfg_attr(not(feature = "gpui"), allow(dead_code))]
    pub(crate) fn retry_initial_access(&self, ready: impl FnOnce() -> bool) {
        let mut state = lock(&self.0.state);
        if !state.initial_access_retry
            || state.snapshot.list_loading
            || state.snapshot.status != HubStatus::Error(ReadError::SignInNeeded)
            || !ready()
        {
            return;
        }
        state.initial_access_retry = false;
        state.snapshot.status = HubStatus::Loading;
        state.changed();
        self.0
            .enqueue(&mut state, Task::Bootstrap, ReadPriority::Visible);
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
