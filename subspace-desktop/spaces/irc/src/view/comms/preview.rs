//! The original message behind a Comms excerpt.

use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::{AnyView, App, WeakEntity, Window};

use crate::Irc;
use crate::comms::Summary;
use crate::message_preview::{self, Message};

pub(super) fn tooltip(
    row: &Summary,
    owner: &WeakEntity<Irc>,
    window: &mut Window,
    cx: &mut App,
) -> AnyView {
    match message(row, owner, cx) {
        Some(message) => message_preview::tooltip(vec![message], None, window, cx),
        None => Tooltip::new(row.preview.clone()).build(window, cx),
    }
}

fn message(row: &Summary, owner: &WeakEntity<Irc>, cx: &App) -> Option<Message> {
    let board = owner.upgrade()?.read(cx);
    let hub = board.hub.as_ref()?.read(cx);
    let held = hub.state.buffer(&row.key.buffer)?;
    let entry = held
        .entries
        .iter()
        .find(|entry| entry.seq == row.preview_seq)?;
    let mentions = crate::conversation::mentions_in(hub, &row.key.buffer, cx);
    Some(Message::new(entry, &mentions, cx))
}
