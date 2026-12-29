//! One comment, drawn with the Framework's comment row: its byline, its
//! text with mentions and references, and what the person may do with it.
//! A deleted comment leaves a tombstone so its replies keep their place.

use gpui_kit::{
    AnyElement, Context, Div, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_api_client::markdown::{MentionStatus, Options, prepare_markdown};
use subspace_api_client::model::DecisionComment;
use subspace_framework::dashboard::comment_thread::{CommentFacts, CommentRow};
use subspace_framework::dashboard::row_menu::MenuChat;
use subspace_framework::dashboard::{Tokens, dates, rich};

use super::{Comments, Origin, Slot};
use crate::Decisions;

/// What a row shows beside the comment itself.
pub(super) struct Row<'a> {
    pub(super) comment: &'a DecisionComment,
    pub(super) comments: &'a Comments,
    /// Root comments carry Reply and their thread's toggle; replies sit
    /// under the thread's rule.
    pub(super) root: bool,
}

pub(super) fn render(
    row: &Row<'_>,
    board: &Decisions,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> Div {
    let comment = row.comment;
    let id = &comment.id;
    let facts = CommentFacts {
        author: comment.author.display_name.clone().into(),
        notes: notes(comment),
        edited: comment.edited_at.is_some(),
        deleted: comment.deleted(),
        nested: !row.root,
        chat: MenuChat::Off,
        spoken: Some(spoken(comment).into()),
    };
    let line = CommentRow::new("decisions", id.clone(), facts);
    if comment.deleted() {
        return line
            .children(row.root.then(|| super::actions::render(row, board, cx)))
            .render(tokens);
    }
    let editing = row.comments.editing(id).map(|draft| draft.view.clone());
    let origin = Origin::Composer(Slot::Edit(id.clone()));
    let conflicted = row.comments.notice_for(&origin).is_some();
    let actions = editing
        .is_none()
        .then(|| super::actions::render(row, board, cx));
    let row = line
        .children((editing.is_none() || conflicted).then(|| body(comment, cx)))
        .children(editing.map(|view| view.into_any_element()))
        .children(actions)
        .children(super::delete::confirm(row, tokens, cx))
        .render(tokens);
    match board.comment_anchor(id) {
        Some(anchor) => div().min_w_0().child(
            div()
                .id("decision-comment-target")
                .min_w_0()
                .anchor_scroll(Some(anchor))
                .child(row),
        ),
        None => row,
    }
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

/// When it was written, marked as an agent's when it was.
fn notes(comment: &DecisionComment) -> String {
    let written = dates::stamp(&comment.created_at);
    if comment.author.kind == "agent" {
        format!("Agent · {written}")
    } else {
        written
    }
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
            "authorUserId": "user-alex",
            "author": {"userId": "user-alex", "displayName": "Alex", "available": true, "kind": "human"},
            "body": "Thanks @[S](member:user-sam).",
            "version": 1,
            "createdAt": "2026-12-01T10:00:00Z",
            "mentions": [{"userId": "user-sam", "status": "canRead", "displayName": "Sam"}],
        }))
        .unwrap();
        let prepared = prepared(&comment);
        assert!(prepared.contains("Sam"), "{prepared}");
        assert!(!prepared.contains("member:"), "{prepared}");
    }
}
