//! The Stop action for running requests and their verified agent replies.

use gpui_kit::component::Disableable as _;
use gpui_kit::{AnyElement, IntoElement as _, SharedString};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::panel::IconName;

use super::{Entry, RowContext};
use crate::conversation::reacting;

fn button(id: String, entry: &Entry, context: &RowContext) -> AnyElement {
    let agent = context.stops.get(&entry.seq);
    let name = agent.map_or_else(
        || "Stop agent".to_owned(),
        |agent| format!("Stop {}", agent.ship),
    );
    let msgid = entry
        .line
        .id
        .clone()
        .filter(|_| context.actions.react && agent.is_some_and(|agent| agent.running));
    let conversation = context.conversation.clone();
    action_button(
        SharedString::from(id),
        Intent::Quiet,
        Some(IconName::Square),
        "Stop",
    )
    .accessibility_label(name.clone())
    .tooltip(name)
    .disabled(msgid.is_none())
    .on_click(move |_, _, cx| {
        if let Some(msgid) = &msgid {
            _ = conversation.update(cx, |this, cx| {
                reacting::request_stop(this, msgid.clone(), cx);
            });
        }
    })
    .into_any_element()
}

pub(super) fn toolbar(entry: &Entry, context: &RowContext) -> Option<AnyElement> {
    (context.actions.fleet_channel || context.stops.contains_key(&entry.seq))
        .then(|| button(format!("irc-line:{}:stop", entry.seq), entry, context))
}

/// A running request may only be visible in the inspector, such as in Comms.
pub(in crate::transcript) fn thread(entry: &Entry, context: &RowContext) -> Option<AnyElement> {
    context.stops.contains_key(&entry.seq).then(|| {
        button(
            format!("irc-thread-line:{}:stop", entry.seq),
            entry,
            context,
        )
    })
}
