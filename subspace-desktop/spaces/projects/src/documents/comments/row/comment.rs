use super::super::Slot;
use super::{CommentsPane, SCOPE, actions};
use gpui_kit::{
    AnyElement, Context, Div, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, TestSupportExt as _, div,
};
use subspace_api_client::{
    documents::DocumentComment,
    markdown::{MentionStatus, Options, prepare_markdown},
};
use subspace_framework::dashboard::{
    Tokens,
    comment_thread::{CommentFacts, CommentRow},
    dates, rich,
    row_menu::MenuChat,
};

pub(super) fn comment(
    pane: &CommentsPane,
    comment: &DocumentComment,
    nested: bool,
    tokens: &Tokens,
    cx: &mut Context<CommentsPane>,
) -> Div {
    let deleted = comment.deleted_at.is_some();
    let author = comment.actual_author.attribution();
    let written = dates::stamp(&comment.created_at);
    let facts = CommentFacts {
        spoken: Some(if deleted {
            format!("Deleted comment by {author}").into()
        } else {
            format!("Comment by {author}, {written}").into()
        }),
        author: author.into(),
        notes: if comment.actual_author.kind == "agent" {
            format!("Agent · {written}")
        } else {
            written
        },
        edited: comment.edited_at.is_some(),
        deleted,
        nested,
        chat: MenuChat::Off,
    };
    let slot = Slot::Edit(comment.id.clone());
    let form = pane.form(&slot, tokens, cx);
    // While it is edited, its text shows once it is no longer what the person
    // started from: somebody else changed it.
    let started = pane.discussion.read(cx).drafts.get(&slot);
    let changed = started.is_none_or(|draft| draft.original() != comment.body);
    let row = CommentRow::new(SCOPE, comment.id.clone(), facts)
        .children((!deleted && changed).then(|| body(comment)))
        .children(form)
        .children(actions::of_comment(pane, comment, tokens, cx))
        .render(tokens);
    let row = row.into_any_element();
    // A link to a first comment leads to its thread, with the quote above it.
    let row = if nested {
        pane.anchored_comment(&comment.id, row)
    } else {
        row
    };
    div().w_full().min_w_0().child(row)
}

/// The comment's Markdown, with its mentions as people's names.
fn body(comment: &DocumentComment) -> AnyElement {
    let mentions: Vec<_> = comment
        .mentions
        .iter()
        .filter_map(|mention| {
            let name = mention.display_name.as_deref()?;
            Some(MentionStatus::new(&mention.user_id, name))
        })
        .collect();
    let markdown = prepare_markdown(&comment.body, &Options::new(&[], &mentions));
    let id = format!("document-comment-body:{}", comment.id);
    let text = SharedString::from(format!("document-comment-text:{}", comment.id));
    div()
        .id(SharedString::from(id))
        .test_support()
        .w_full()
        .min_w_0()
        .child(rich::rich_text_prepared(text, markdown, |_, _, _| false).chat(MenuChat::Off))
        .into_any_element()
}
