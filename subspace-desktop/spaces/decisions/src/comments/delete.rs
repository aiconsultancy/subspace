//! The question under a comment before it is deleted.

use gpui_kit::{AnyElement, ClickEvent, Context};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::comment_thread::DeleteQuestion;

use super::Origin;
use super::row::Row;
use crate::Decisions;

/// The question, while the person is deciding whether to delete the row's
/// comment.
pub(super) fn confirm(
    row: &Row<'_>,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> Option<AnyElement> {
    let id = row.comment.id.clone();
    if row.comments.deleting.as_ref() != Some(&id) {
        return None;
    }
    let origin = Origin::Delete(id.clone());
    let question = DeleteQuestion {
        scope: "decisions".into(),
        id: id.clone().into(),
        notice: row
            .comments
            .notice_for(&origin)
            .map(|words| words.to_owned().into()),
        deleting: row.comments.drafts.sending.as_ref() == Some(&origin),
    };
    let keep = cx.listener(|this, _: &ClickEvent, _, cx| this.ask_delete(None, cx));
    let delete = cx.listener(move |this, _: &ClickEvent, window, cx| {
        this.confirm_delete(&id, window, cx);
    });
    Some(question.render(keep, delete, tokens))
}
