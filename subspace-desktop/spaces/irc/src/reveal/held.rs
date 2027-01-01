//! The waiting line once its buffer holds it: finding it, then showing it in
//! its thread or among the channel's messages.

use gpui_kit::{Context, Window};
use subspace_client_irc::BufferKey;

use super::thread_link::show_conversation;
use super::{Pending, request};
use crate::{Irc, dock, store};

/// What showing a held line needs to know about it.
struct Held {
    seq: i64,
    id: Option<String>,
    is_reply: bool,
}

/// Scrolls to the waiting line when its buffer holds it. True when it did.
pub(super) fn settled(board: &mut Irc, cx: &mut Context<Irc>) -> bool {
    let Some(pending) = board.reveal.clone() else {
        return true;
    };
    let Some(line) = find(board, &pending, cx) else {
        return false;
    };
    board.reveal = None;
    if pending.reply.is_some() {
        request::deliver(board, pending, true, cx);
    } else {
        show(board, pending, line, cx);
    }
    true
}

fn find(board: &Irc, pending: &Pending, cx: &Context<Irc>) -> Option<Held> {
    let state = &board.hub.as_ref()?.read(cx).state;
    let mut entries = state.buffer(&pending.buffer)?.entries.iter();
    let entry = entries.find(|entry| {
        if pending.thread {
            entry.line.id.as_deref() == Some(pending.id.as_str())
        } else {
            store::document_id(&entry.line) == pending.id
        }
    })?;
    Some(Held {
        seq: entry.seq,
        id: entry.line.id.clone(),
        is_reply: entry.line.reply_to.is_some(),
    })
}

fn show(board: &Irc, pending: Pending, line: Held, cx: &mut Context<Irc>) {
    let in_thread = pending.thread || line.is_reply && supports_threads(board, &pending.buffer, cx);
    dock::with_window(board, cx, move |board, window, cx| {
        if in_thread && let Some(id) = line.id {
            show_in_thread(board, &pending, id, window, cx);
        } else if let Some(hosted) = board.dock.open.get(&pending.buffer) {
            hosted
                .entity
                .update(cx, |conversation, cx| conversation.reveal(line.seq, cx));
        }
    });
}

fn show_in_thread(
    board: &mut Irc,
    pending: &Pending,
    id: String,
    window: &mut Window,
    cx: &mut Context<Irc>,
) {
    if pending.open_after_load {
        show_conversation(board, &pending.buffer, window, cx);
    }
    if board.dock.focused.as_ref() == Some(&pending.buffer) {
        if let Some(view) = board.dock.open.get(&pending.buffer) {
            view.entity.update(cx, |v, cx| v.show_messages(cx));
        }
        crate::thread::open(board, &pending.buffer, id, window, cx);
    }
}

fn supports_threads(board: &Irc, buffer: &BufferKey, cx: &Context<Irc>) -> bool {
    board.hub.as_ref().is_some_and(|hub| {
        let roster = hub.read(cx).roster(&buffer.network, cx);
        crate::thread::has_tab(&roster, buffer)
    })
}
