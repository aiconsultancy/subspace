//! Validate the selected request again before sending a direct Stop.

use gpui_kit::{App, Context};

use super::{STOP_REACTION, can_react, toggle_gated};
use crate::conversation::Conversation;
use crate::reactions::stop as targets;

/// Sends Stop only while the message still names a running request.
pub(crate) fn request_stop(this: &mut Conversation, msgid: String, cx: &mut Context<Conversation>) {
    let ship = can_react(this, cx)
        .then(|| running_ship(this, &msgid, cx))
        .flatten();
    let Some(ship) = ship else {
        this.reacting.notice = Some("Stop is unavailable for this message.".to_owned());
        cx.notify();
        return;
    };
    toggle_gated(
        this,
        (msgid, STOP_REACTION.to_owned()),
        true,
        Some(ship),
        cx,
    );
}

fn running_ship(this: &Conversation, msgid: &str, cx: &App) -> Option<String> {
    let hub = this.hub.read(cx);
    let held = hub.state.buffer(&this.buffer)?;
    let roster = hub.roster(&this.buffer.network, cx);
    let sources = targets::Sources {
        buffer: &this.buffer,
        held,
        statuses: &this.statuses.shown,
        roster: &roster,
    };
    targets::concerning(&sources, msgid)
        .filter(|agent| agent.running)
        .map(|agent| agent.ship)
}
