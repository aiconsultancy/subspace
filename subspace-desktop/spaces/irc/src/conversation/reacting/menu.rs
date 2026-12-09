//! The same reaction choices at the toolbar button or keyboard-focused message.

use gpui_kit::{Context, Entity, Window};
use subspace_framework::dashboard::anchored::Anchor;

use crate::conversation::Conversation;
use crate::reactions::gate;
use crate::transcript::reactions as pills;
use subspace_irc_core::reactions::choices::choices;

/// Opens the reaction choices for the keyboard-focused message, at that
/// message, when it can take reactions.
pub(in crate::conversation) fn open_choices(
    this: &mut Conversation,
    window: &mut Window,
    cx: &mut Context<Conversation>,
) {
    if let Some(seq) = this.keyboard.at.map(|at| at.seq) {
        open_at(
            this,
            seq,
            this.reacting.anchors.keyboard.clone(),
            window,
            cx,
        );
    }
}

/// Opens reactions at the toolbar's own button, even for a keyboard-focused row.
pub(crate) fn open_choices_for(
    this: &mut Conversation,
    seq: i64,
    window: &mut Window,
    cx: &mut Context<Conversation>,
) {
    open_at(
        this,
        seq,
        this.reacting.anchors.reaction.clone(),
        window,
        cx,
    );
}

fn open_at(
    this: &mut Conversation,
    seq: i64,
    anchor: Entity<Anchor>,
    window: &mut Window,
    cx: &mut Context<Conversation>,
) {
    let msgid = this
        .hub
        .read(cx)
        .state
        .buffer(&this.buffer)
        .and_then(|held| held.entries.iter().find(|entry| entry.seq == seq))
        .and_then(|entry| entry.line.id.clone());
    let Some(msgid) = msgid.filter(|_| this.reacting.supported) else {
        let refused = gate::refusal(&this.buffer.target, &this.roster);
        this.reacting.notice =
            Some(refused.unwrap_or_else(|| "This message cannot take reactions here.".to_owned()));
        cx.notify();
        return;
    };
    let summaries = this.reacting.shown.get(&seq).cloned().unwrap_or_default();
    let offered = choices(&summaries);
    let me = this.me.clone();
    anchor.update(cx, |anchor, cx| {
        anchor.show_menu_with(window, cx, move |menu, _, _| {
            pills::menu_items(menu, &offered, &msgid, &me)
        });
    });
}
