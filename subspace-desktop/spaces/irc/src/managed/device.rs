//! This install's device ID, kept in the state file with the app's other
//! choices. The core makes and checks it.

use gpui_kit::App;
use subspace_framework::dashboard::prefs;
use subspace_irc_core::managed::device::{generate, parse};

/// The state-file key.
pub(crate) const KEY: &str = "irc.device";

/// This install's device ID: the stored one, else a new one, stored.
pub(crate) fn load(cx: &mut App) -> String {
    if let Some(device) = parse(prefs::get(cx, KEY).as_deref()) {
        return device;
    }
    let device = generate();
    prefs::set(cx, KEY, device.clone());
    device
}
