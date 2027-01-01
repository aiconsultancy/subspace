//! What the tests over the real board share.
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, VisualTestContext};
use subspace_api_client::channel_status::ChannelStatus;

use crate::hub::{Hub, briefings::Scope};

/// The fixture fleet answers with `statuses` for the reader now in front.
pub(super) fn show_statuses(
    hub: &Entity<Hub>,
    statuses: Vec<ChannelStatus>,
    cx: &mut VisualTestContext,
) {
    hub.update(cx, |hub, cx| {
        hub.briefings.scope = Scope::read(hub, cx);
        hub.briefings
            .apply([("aurora".into(), Ok(statuses))].into());
        cx.notify();
    });
    cx.run_until_parked();
}

pub(super) fn press(id: &'static str, cx: &mut VisualTestContext) {
    cx.update(|window, cx| window.click(id, cx));
    cx.run_until_parked();
}
