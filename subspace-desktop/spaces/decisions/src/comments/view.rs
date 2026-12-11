//! The page's Comments section: root comments oldest first, each thread's
//! replies under the Framework's hairline rule, and the composer for a new
//! comment.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, ClickEvent, Context, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _,
    TestSupportExt as _, div,
};
use subspace_api_client::model::{DecisionComment, DecisionDetail};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::{Tokens, comment_thread, feedback};
use subspace_framework::lucide::IconName;

use super::row::{self, Row};
use super::{Comments, Status, Thread};
use crate::Decisions;

/// The section for `detail`, once its comments are being read.
pub(crate) fn render(
    board: &Decisions,
    detail: &DecisionDetail,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> Option<AnyElement> {
    let comments = board
        .comments
        .as_ref()
        .filter(|comments| comments.decision == detail.id)
        .filter(|comments| comments.status != Status::Unsupported)?;
    let mut section = v_flex()
        .id("decisions-comments")
        .test_support()
        .aria_label("Comments")
        .w_full()
        .min_w_0()
        .gap_4()
        .child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .child("Comments"),
        );
    section = match &comments.status {
        Status::Loading => section.child(line(
            "decisions-comments-loading",
            feedback::loading_line(
                tokens,
                "decisions-comments-loading-text",
                "Loading comments…",
            ),
        )),
        Status::Failed(message) => section.child(failed(message, tokens, cx)),
        Status::Ready if comments.roots.is_empty() => section.child(line(
            "decisions-comments-empty",
            feedback::empty_line(tokens, "decisions-comments-empty-text", "No comments yet."),
        )),
        Status::Ready | Status::Unsupported => section
            .children(
                comments
                    .roots
                    .iter()
                    .map(|root| thread(board, comments, root, tokens, cx)),
            )
            .children(more(
                "decisions-comments-more",
                "Load more comments",
                comments.next.is_some(),
                cx.listener(|this, _: &ClickEvent, _, cx| this.more_comments(cx)),
            )),
    };
    if board.can_comment() {
        section = section.child(
            div()
                .id("decisions-comment-composer")
                .test_support()
                .w_full()
                .min_w_0()
                .child(comments.drafts.root.view.clone()),
        );
    }
    Some(section.into_any_element())
}

fn failed(message: &str, tokens: &Tokens, cx: &mut Context<Decisions>) -> AnyElement {
    v_flex()
        .gap_2()
        .child(line(
            "decisions-comments-failed",
            feedback::empty_line(
                tokens,
                "decisions-comments-failed-text",
                format!("Comments couldn't be read. {message}"),
            ),
        ))
        .child(
            h_flex().child(
                action_button(
                    "decisions-comments-retry",
                    Intent::Neutral,
                    Some(IconName::RotateCw),
                    "Retry",
                )
                .accessibility_label("Read the comments again")
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.read_comments(cx))),
            ),
        )
        .into_any_element()
}

/// A root comment with its open thread and, while replying, the reply
/// composer.
fn thread(
    board: &Decisions,
    comments: &Comments,
    root: &DecisionComment,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> AnyElement {
    let head_row = Row {
        comment: root,
        comments,
        root: true,
    };
    let head = row::render(&head_row, board, tokens, cx);
    let replying = comments
        .drafts
        .replies
        .get(&root.id)
        .map(|draft| draft.view.clone());
    // A reply kept from an earlier visit shows with its thread closed.
    let open = comments.threads.get(&root.id).filter(|thread| thread.open);
    if open.is_none() && replying.is_none() {
        return head.into_any_element();
    }
    let mut replies = Vec::new();
    let mut notes = Vec::new();
    if let Some(thread) = open {
        replies.extend(thread.items.iter().map(|reply| {
            let reply_row = Row {
                comment: reply,
                root: false,
                ..head_row
            };
            row::render(&reply_row, board, tokens, cx)
        }));
        notes = thread_notes(&root.id, thread, tokens, cx);
    }
    notes.extend(replying.map(|view| {
        div()
            .id(SharedString::from(format!(
                "decisions-comment-composer:{}",
                root.id
            )))
            .test_support()
            .child(view)
            .into_any_element()
    }));
    if !notes.is_empty() {
        let under = v_flex().w_full().min_w_0().gap_2().children(notes);
        replies.push(comment_thread::nested(under, tokens));
    }
    comment_thread::thread(head, replies).into_any_element()
}

/// Under an open thread: reading, a failed read, or Load more replies.
fn thread_notes(
    root: &str,
    thread: &Thread,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> Vec<AnyElement> {
    let mut notes = Vec::new();
    if thread.loading && thread.items.is_empty() {
        notes.push(
            feedback::loading_line(
                tokens,
                format!("decisions-comment-replies-loading:{root}"),
                "Loading replies…",
            )
            .into_any_element(),
        );
    }
    if thread.failed {
        notes.push(
            feedback::empty_line(
                tokens,
                format!("decisions-comment-replies-failed:{root}"),
                "Replies couldn't be read. Hide and show them to try again.",
            )
            .into_any_element(),
        );
    }
    let more_of = root.to_owned();
    notes.extend(more(
        format!("decisions-comment-replies-more:{root}"),
        "Load more replies",
        thread.next.is_some(),
        cx.listener(move |this, _: &ClickEvent, _, cx| this.more_replies(&more_of, cx)),
    ));
    notes
}

/// A one-line note that tests and assistive technology can find.
fn line(id: &'static str, note: gpui_kit::Div) -> AnyElement {
    div()
        .id(id)
        .test_support()
        .w_full()
        .min_w_0()
        .child(note)
        .into_any_element()
}

fn more(
    id: impl Into<gpui_kit::ElementId>,
    label: &'static str,
    shown: bool,
    on_click: impl Fn(&ClickEvent, &mut gpui_kit::Window, &mut gpui_kit::App) + 'static,
) -> Option<AnyElement> {
    shown.then(|| {
        h_flex()
            .child(
                action_button(id, Intent::Neutral, Some(IconName::ChevronDown), label)
                    .on_click(on_click),
            )
            .into_any_element()
    })
}
