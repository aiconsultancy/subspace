//! The desktop's GPUI account-ready callback for a hub.

use gpui_kit::App;

use super::Hub;
use crate::{NativeLease, native};

impl Hub {
    /// Resume the initial connection once this hub's native account is usable.
    pub fn reconnect_when_account_ready(&self, cx: &App) {
        if let Some(NativeLease(lease)) = self.0.client.native_lease {
            self.reconnect_when(|| native::ready(cx, lease));
        }
    }
}
