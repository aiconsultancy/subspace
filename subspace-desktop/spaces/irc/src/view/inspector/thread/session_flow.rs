//! **View in Session Flow** action on fleet channel threads, gated on the
//! `session-flow@1/open-thread` navigation contract responder.

use gpui_kit::{AnyElement, App, IntoElement as _};
use subspace_client_fleet::navigation::OpenSessionFlowThread;
use subspace_client_irc::{BufferKey, Target};
use subspace_framework::dashboard::DashboardEvent;
use subspace_framework::dashboard::action::{Intent, icon_button};
use subspace_framework::dashboard::contracts::{self, MessageKey};
use subspace_framework::lucide::IconName;

use crate::Irc;
use crate::thread::Thread;

/// Returns the **View in Session Flow** button when `buffer` is a fleet
/// channel, `thread.root_id` is non-empty, and a responder for
/// [`OpenSessionFlowThread`] is registered.
pub(super) fn button(
    thread: &Thread,
    (board, buffer): (&Irc, &BufferKey),
    cx: &App,
) -> Option<AnyElement> {
    if thread.root_id.is_empty() {
        return None;
    }
    let Target::Channel(channel) = &buffer.target else {
        return None;
    };
    contracts::navigation_target(
        crate::ID,
        MessageKey::request::<OpenSessionFlowThread>(),
        cx,
    )?;
    let hub = board.hub.as_ref()?.read(cx);
    let roster = hub.roster(&buffer.network, cx);
    let fleet_id = crate::live::fleet_id(&roster, channel)?;

    let mut navigation =
        OpenSessionFlowThread::navigation_for(fleet_id, "irc", channel, &thread.root_id);
    navigation.origin = crate::back::place(buffer);
    let owner = board.me.clone();
    Some(
        icon_button(
            "irc-thread-session-flow",
            Intent::Quiet,
            IconName::GitBranch,
            "View in Session Flow",
        )
        .on_click(move |_, _, cx| {
            _ = owner.update(cx, |_, cx| {
                cx.emit(DashboardEvent::Navigate(navigation.clone()));
            });
        })
        .into_any_element(),
    )
}
