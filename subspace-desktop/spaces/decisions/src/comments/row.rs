//! One comment: its byline, its text with mentions and references, and
//! what the person may do with it. A deleted comment leaves a tombstone so
//! its replies keep their place.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _,
    TestSupportExt as _, div,
};
use subspace_api_client::markdown::{MentionStatus, Options, prepare_markdown};
use subspace_api_client::model::DecisionComment;
use subspace_framework::dashboard::row_menu::MenuChat;
use subspace_framework::dashboard::{Tokens, dates, rich};

use super::{Comments, Slot};
use crate::Decisions;

/// What a row shows beside the comment itself.
pub(super) struct Row<'a> {
    pub(super) comment: &'a DecisionComment,
    pub(super) comments: &'a Comments,
    /// Root comments carry Reply and their thread's toggle.
    pub(super) root: bool,
}

pub(super) fn render(
    row: &Row<'_>,
    board: &Decisions,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> AnyElement {
    let comment = row.comment;
    let id = &comment.id;
    let editing = row
        .comments
        .edit
        .as_ref()
        .filter(|(at, _, _)| at == id)
        .map(|(_, _, draft)| draft.view.clone());
    let conflicted = row.comments.notice_for(&Slot::Edit(id.clone())).is_some();
    let mut column = v_flex()
        .id(SharedString::from(format!("decisions-comment:{id}")))
        .test_support()
        .aria_label(spoken(comment))
        .w_full()
        .min_w_0()
        .gap_2()
        .child(byline(comment, tokens));
    if comment.deleted() {
        return column
            .child(
                div()
                    .id(SharedString::from(format!(
                        "decisions-comment-tombstone:{id}"
                    )))
                    .test_support()
                    .text_color(tokens.muted)
                    .child("Comment deleted"),
            )
            .children(row.root.then(|| super::actions::render(row, board, cx)))
            .into_any_element();
    }
    if editing.is_none() || conflicted {
        column = column.child(body(comment, cx));
    }
    column
        .children(editing)
        .when(!is_editing(row), |column| {
            column.child(super::actions::render(row, board, cx))
        })
        .children(super::delete::confirm(row, tokens, cx))
        .into_any_element()
}

fn is_editing(row: &Row<'_>) -> bool {
    row.comments
        .edit
        .as_ref()
        .is_some_and(|(at, _, _)| at == &row.comment.id)
}

fn spoken(comment: &DecisionComment) -> String {
    if comment.deleted() {
        return format!("Deleted comment by {}", comment.author.display_name);
    }
    format!(
        "Comment by {}, {}",
        comment.author.display_name,
        dates::stamp(&comment.created_at)
    )
}

fn byline(comment: &DecisionComment, tokens: &Tokens) -> Div {
    let id = &comment.id;
    let mut notes = dates::stamp(&comment.created_at);
    if comment.author.kind.as_deref() == Some("agent") {
        notes = format!("Agent · {notes}");
    }
    if comment.edited_at.is_some() && !comment.deleted() {
        notes.push_str(" · Edited");
    }
    h_flex()
        .w_full()
        .min_w_0()
        .items_baseline()
        .flex_wrap()
        .gap_x_2()
        .child(
            div()
                .min_w_0()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .child(rich::plain_text_with(
                    SharedString::from(format!("decisions-comment-author:{id}")),
                    &comment.author.display_name,
                    MenuChat::Off,
                )),
        )
        .child(
            div()
                .min_w_0()
                .text_size(tokens.secondary_size())
                .text_color(tokens.muted)
                .child(rich::plain_text_with(
                    SharedString::from(format!("decisions-comment-time:{id}")),
                    &notes,
                    MenuChat::Off,
                )),
        )
}

/// The comment's Markdown, its mentions as the people's names and its
/// tracker references linked, as the page's own text is.
fn body(comment: &DecisionComment, cx: &mut Context<Decisions>) -> AnyElement {
    let issues = crate::open_issue::prose_issues(cx);
    let markdown = crate::page::references::link_markdown(
        subspace_api_client::documents::link_markdown(&prepared(comment)),
        &issues,
    );
    div()
        .id(SharedString::from(format!(
            "decisions-comment-body:{}",
            comment.id
        )))
        .test_support()
        .w_full()
        .min_w_0()
        .child(
            rich::rich_text_prepared(
                SharedString::from(format!("decisions-comment-text:{}", comment.id)),
                markdown,
                crate::open_issue::prose_action(cx),
            )
            .chat(MenuChat::Off),
        )
        .into_any_element()
}

fn prepared(comment: &DecisionComment) -> String {
    let mentions: Vec<_> = comment
        .mentions
        .iter()
        .filter_map(|mention| {
            Some(MentionStatus::new(
                &mention.user_id,
                mention.display_name.as_deref()?,
            ))
        })
        .collect();
    prepare_markdown(&comment.body, &Options::new(&[], &mentions))
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use subspace_api_client::model::DecisionComment;

    use super::prepared;

    #[test]
    fn a_mention_reads_as_the_person_s_name() {
        let comment: DecisionComment = serde_json::from_value(json!({
            "id": "c1",
            "author": {"userId": "user-alex", "displayName": "Alex"},
            "body": "Thanks @[S](member:user-sam).",
            "version": 1,
            "createdAt": "2026-12-01T10:00:00Z",
            "mentions": [{"userId": "user-sam", "status": "member", "displayName": "Sam"}],
        }))
        .unwrap();
        let prepared = prepared(&comment);
        assert!(prepared.contains("Sam"), "{prepared}");
        assert!(!prepared.contains("member:"), "{prepared}");
    }
}
