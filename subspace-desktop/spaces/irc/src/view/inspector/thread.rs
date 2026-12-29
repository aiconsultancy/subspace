//! The **Thread** tab: the chosen thread of the conversation in front, top
//! to bottom its root message, a request's expandable status line,
//! then the replies grouped by author as the transcript groups them, or an
//! honest line when there are none. With no thread chosen it says how to
//! open one. Its footer holds the reply editor and its delivery scope. See [`crate::thread`].

mod drafts;
mod footer;
mod origin;
mod session_flow;
mod steps;

pub(crate) use footer::bind_keys;

use gpui_kit::base::ElementExt as _;
use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, App, Context, Entity, InteractiveElement as _, IntoElement, ParentElement as _,
    Role, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _,
};
use subspace_client_irc::BufferKey;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::{Tokens, feedback, workspace};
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
    let links = std::sync::Arc::new(crate::text::ThreadLinks {
        board: cx.weak_entity(),
        first: Default::default(),
    });
    let inspector = inspector.child(body(board, links.clone(), cx));
    match footer::footer(board, links, cx) {
        Some(footer) => inspector.footer(footer),
        None => inspector,
    }
}

/// The tab's body for the conversation in front.
fn body(board: &Irc, links: crate::text::ReplyLink, cx: &mut Context<Irc>) -> AnyElement {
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
            content(&thread, (board, buffer), conversation, links, cx)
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
    links: crate::text::ReplyLink,
    cx: &App,
) -> AnyElement {
    let timeline = thread.timeline.as_ref();
    let scope = board.threads.selection_scope(buffer).unwrap_or_default();
    let mut context = conversation.read(cx).row_context(cx);
    context.reply_link = Some(links);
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
                .child(origin::bar(thread, (board, buffer), conversation, cx))
                .child(thread_message(&thread.root, (false, false), &context, cx))
                .children(timeline.map(|timeline| steps::summary(timeline, board, buffer)))
                .children(
                    timeline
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
            timeline
                .filter(|_| board.threads.status_expanded(buffer))
                .map(|timeline| steps::section(timeline, (board, buffer, thread), cx)),
        )
        .child(replies(thread, (board, buffer), &context, cx))
        .text_selection_scope(scope)
        .into_any_element()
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
