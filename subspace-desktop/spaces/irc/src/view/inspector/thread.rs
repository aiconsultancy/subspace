//! The **Thread** tab: the chosen thread of the conversation in front, top
//! to bottom its root message, a request's expandable status line,
//! then the replies grouped by author as the transcript groups them, or an
//! honest line when there are none. With no thread chosen it says how to
//! open one. Its footer holds the reply editor and its delivery scope. See [`crate::thread`].

mod drafts;
mod footer;
pub(crate) use footer::bind_keys;
mod steps;

use gpui_kit::base::ElementExt as _;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, ClipboardItem, Context, Entity, InteractiveElement as _, IntoElement,
    ParentElement as _, Role, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _,
};
use subspace_client_irc::{BufferKey, Target};
use subspace_framework::dashboard::action::{Intent, action_button, icon_button};
use subspace_framework::dashboard::{Tokens, feedback, truncated, workspace};
use subspace_framework::lucide::IconName;

use crate::Irc;
use crate::thread::Thread;
use crate::transcript::{RowContext, thread_message};

/// What the tab says before a thread is chosen.
pub(crate) const PROMPT: &str = "Select a message to preview its thread.";
/// What the tab says for a thread with no replies yet.
pub(crate) const NO_REPLIES: &str = "No replies yet.";

/// Attach the thread's retained scroll state to the inspector that shows it.
pub(in crate::view) fn in_inspector(
    mut inspector: workspace::Inspector,
    board: &Irc,
    cx: &mut Context<Irc>,
) -> workspace::Inspector {
    if let Some(scroll) = board
        .dock
        .focused
        .as_ref()
        .and_then(|buffer| board.threads.scroll(buffer))
    {
        inspector = inspector.track_scroll(scroll);
    }
    let first = crate::text::ReplyLink::default();
    let inspector = inspector.child(body(board, first.clone(), cx));
    match footer::footer(board, first, cx) {
        Some(footer) => inspector.footer(footer),
        None => inspector,
    }
}

/// The tab's body for the conversation in front.
fn body(board: &Irc, first: crate::text::ReplyLink, cx: &mut Context<Irc>) -> AnyElement {
    let Some(buffer) = board.dock.focused.as_ref() else {
        return prompt(cx);
    };
    let Some(conversation) = board.dock.open.get(buffer).map(|hosted| &hosted.entity) else {
        return prompt(cx);
    };
    let view = conversation.read(cx);
    let hub = view.hub.read(cx);
    let missing = view.reply_drafts.missing(buffer, &hub.state, cx);
    let body = match board.threads.shown(buffer) {
        Some(thread) => {
            crate::thread::references::schedule(board, buffer, &thread, cx);
            content(&thread, (board, buffer), conversation, first, cx)
        }
        None => prompt(cx),
    };
    v_flex()
        .w_full()
        .min_w_0()
        .gap_4()
        .children(drafts::missing(missing, conversation, cx))
        .child(body)
        .into_any_element()
}

/// The one line that says how to open a thread.
fn prompt(cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    feedback::empty_line(&tokens, "irc-thread-prompt", PROMPT)
        .id("irc-thread-prompt-line")
        .role(Role::Note)
        .aria_label(PROMPT)
        .test_support()
        .into_any_element()
}

/// The root, the timeline and the replies.
fn content(
    thread: &Thread,
    (board, buffer): (&Irc, &BufferKey),
    conversation: &Entity<crate::conversation::Conversation>,
    first: crate::text::ReplyLink,
    cx: &App,
) -> AnyElement {
    let scope = board.threads.selection_scope(buffer).unwrap_or_default();
    let mut context = conversation.read(cx).row_context(cx);
    context.reply_link = Some(first);
    context.focus = None;
    context.card = None;
    context.target = None;
    v_flex()
        .id("irc-thread")
        .test_support()
        .w_full()
        .min_w_0()
        .gap_6()
        .child(
            v_flex()
                .w_full()
                .min_w_0()
                .gap_2()
                .child(origin(thread, (board, buffer), conversation, cx))
                .child(thread_message(&thread.root, (false, false), &context, cx))
                .children(
                    thread
                        .timeline
                        .as_ref()
                        .map(|timeline| steps::summary(timeline, board, buffer)),
                )
                .children(
                    thread
                        .timeline
                        .is_none()
                        .then(|| {
                            let tokens = Tokens::current(cx);
                            crate::transcript::status::line(
                                &thread.root,
                                (&context.statuses, None),
                                context.now,
                                &tokens,
                                cx,
                            )
                        })
                        .flatten(),
                ),
        )
        .children(
            thread
                .timeline
                .as_ref()
                .filter(|_| board.threads.status_expanded(buffer))
                .map(|timeline| steps::section(timeline, (board, buffer, thread), cx)),
        )
        .child(replies(thread, (board, buffer), &context, cx))
        .text_selection_scope(scope)
        .into_any_element()
}

fn origin(
    thread: &Thread,
    (board, buffer): (&Irc, &BufferKey),
    conversation: &Entity<crate::conversation::Conversation>,
    cx: &App,
) -> impl IntoElement {
    let tokens = Tokens::current(cx);
    let channel = match &buffer.target {
        Target::Channel(channel) => channel.clone(),
        _ => String::new(),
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

/// `Replies`, or `Replies in this thread` for a follow-up request made as
/// a reply, whose tab lists its whole thread's replies.
pub(crate) fn replies_heading(thread: &Thread) -> &'static str {
    if thread.nested {
        "Replies in this thread"
    } else {
        "Replies"
    }
}

/// The replies under their heading and count, grouped by author, or the
/// line that says there are none yet.
/// For a follow-up request made as a reply, the heading says the replies
/// are the whole thread's, as its own status line counts none.
fn replies(
    thread: &Thread,
    (board, buffer): (&Irc, &BufferKey),
    context: &RowContext,
    cx: &App,
) -> AnyElement {
    let tokens = Tokens::current(cx);
    let title = match thread.reply_count {
        0 => "Replies".to_owned(),
        count => format!("{} · {count}", replies_heading(thread)),
    };
    let section = workspace::section(title, cx).test_support();
    if thread.replies.is_empty() {
        return section
            .child(
                feedback::empty_line(&tokens, "irc-thread-no-replies", NO_REPLIES)
                    .id("irc-thread-no-replies-line")
                    .test_support(),
            )
            .into_any_element();
    }
    let skipped = thread
        .replies
        .len()
        .saturating_sub(board.threads.visible_replies(buffer));
    let shown = &thread.replies[skipped..];
    let continues = crate::thread::continues(shown);
    section
        .children((skipped > 0).then(|| show_earlier(board, buffer, skipped)))
        .child(
            v_flex()
                .id("irc-thread-replies")
                .test_support()
                .w_full()
                .min_w_0()
                .gap_2()
                .border_l_1()
                .border_color(tokens.line)
                .pl_3()
                .children(shown.iter().zip(continues).map(|(entry, continues)| {
                    thread_message(entry, (continues, true), context, cx)
                })),
        )
        .into_any_element()
}

fn show_earlier(board: &Irc, buffer: &BufferKey, skipped: usize) -> impl IntoElement {
    let owner = board.me.clone();
    let buffer = buffer.clone();
    let count = skipped.min(crate::thread::MAX_REPLIES);
    action_button(
        "irc-thread-earlier",
        Intent::Quiet,
        Some(IconName::ChevronUp),
        format!(
            "Show {count} earlier {}",
            if count == 1 { "reply" } else { "replies" }
        ),
    )
    .on_click(move |_, _, cx| {
        _ = owner.update(cx, |board, cx| {
            board.threads.show_earlier(&buffer);
            crate::thread::visible_attachments(board, cx);
            cx.notify();
        });
    })
}
