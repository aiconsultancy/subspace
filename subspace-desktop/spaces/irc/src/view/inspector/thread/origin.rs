//! Header bar above the thread root: channel label, unpin, **View in Session
//! Flow** (when eligible), copy link, and jump-to-message actions.

use gpui_kit::component::h_flex;
use gpui_kit::{App, ClipboardItem, Entity, IntoElement, ParentElement as _, Styled as _};
use subspace_client_irc::{BufferKey, Target};
use subspace_framework::dashboard::action::{Intent, action_button, icon_button};
use subspace_framework::dashboard::{Tokens, truncated};
use subspace_framework::lucide::IconName;

use super::session_flow;
use crate::Irc;
use crate::thread::Thread;

pub(super) fn bar(
    thread: &Thread,
    (board, buffer): (&Irc, &BufferKey),
    conversation: &Entity<crate::conversation::Conversation>,
    cx: &App,
) -> impl IntoElement {
    let tokens = Tokens::current(cx);
    let channel = match &buffer.target {
        Target::Channel(channel) => channel.clone(),
        Target::Query(_) | Target::Server => String::new(),
    };
    let link = thread
        .root
        .line
        .id
        .as_ref()
        .map(|id| crate::markup::thread_url(channel.clone(), id.clone()));
    let seq = root_sequence(thread, buffer, conversation, cx);
    h_flex()
        .w_full()
        .min_w_0()
        .gap_1()
        .child(
            truncated::text("irc-thread-channel", channel)
                .flex_1()
                .text_size(tokens.caption_size())
                .text_color(tokens.muted),
        )
        .children(board.threads.is_pinned(buffer).then(|| unpin(conversation)))
        .children(session_flow::button(thread, (board, buffer), cx))
        .children(link.map(copy_link))
        .child(jump_to_message(board, conversation, seq))
}

fn unpin(conversation: &Entity<crate::conversation::Conversation>) -> impl IntoElement {
    let conversation = conversation.downgrade();
    icon_button(
        "irc-thread-follow",
        Intent::Quiet,
        IconName::PinOff,
        "Unpin thread",
    )
    .on_click(move |_, _, cx| {
        _ = conversation.update(cx, |_, cx| {
            cx.emit(crate::conversation::ConversationEvent::FollowThreads)
        });
    })
}

fn root_sequence(
    thread: &Thread,
    buffer: &BufferKey,
    conversation: &Entity<crate::conversation::Conversation>,
    cx: &App,
) -> i64 {
    conversation
        .read(cx)
        .hub
        .read(cx)
        .state
        .buffer(buffer)
        .and_then(|held| {
            held.entries
                .iter()
                .find(|entry| entry.line.id.as_deref() == Some(&thread.root_id))
        })
        .map_or(thread.root.seq, |entry| entry.seq)
}

fn copy_link(link: String) -> impl IntoElement {
    icon_button(
        "irc-thread-copy-link",
        Intent::Quiet,
        IconName::Link,
        "Copy link",
    )
    .on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(link.clone())))
}

fn jump_to_message(
    board: &Irc,
    conversation: &Entity<crate::conversation::Conversation>,
    seq: i64,
) -> impl IntoElement {
    let owner = board.me.clone();
    let conversation = conversation.downgrade();
    action_button(
        "irc-thread-jump",
        Intent::Quiet,
        Some(IconName::ArrowUpRight),
        "Jump to message",
    )
    .on_click(move |_, _, cx| {
        _ = owner.update(cx, |board, cx| {
            if board.comms.close() {
                board.find_revision = board.find_revision.wrapping_add(1);
                crate::view::publish_visible(board, cx);
                cx.notify();
            }
        });
        _ = conversation.update(cx, |view, cx| view.reveal(seq, cx));
    })
}
