//! What the person may do with a comment: Reply and its thread's toggle on
//! a root, Edit for its author, Delete for its author or an administrator.

use gpui_kit::component::h_flex;
use gpui_kit::{
    AnyElement, ClickEvent, Context, IntoElement as _, ParentElement as _, SharedString,
    Styled as _,
};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::lucide::IconName;

use super::row::Row;
use crate::Decisions;

pub(super) fn render(row: &Row<'_>, board: &Decisions, cx: &mut Context<Decisions>) -> AnyElement {
    let comment = row.comment;
    let id = comment.id.clone();
    let author = comment.author.display_name.clone();
    let mut buttons = h_flex().w_full().min_w_0().flex_wrap().gap_2();
    if row.root && !comment.deleted() && board.can_comment() {
        let root = id.clone();
        buttons = buttons.child(
            action_button(
                SharedString::from(format!("decisions-comment-reply:{id}")),
                Intent::Quiet,
                Some(IconName::Reply),
                "Reply",
            )
            .accessibility_label(format!("Reply to {author}"))
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.start_reply(&root, window, cx);
            })),
        );
    }
    if row.root {
        buttons = buttons.children(thread_toggle(row, cx));
    }
    if board.can_edit_comment(comment) {
        let edited = id.clone();
        buttons = buttons.child(
            action_button(
                SharedString::from(format!("decisions-comment-edit:{id}")),
                Intent::Quiet,
                Some(IconName::Pencil),
                "Edit",
            )
            .accessibility_label("Edit your comment")
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.start_edit(&edited, window, cx);
            })),
        );
    }
    if board.can_delete_comment(comment) {
        let deleted = id.clone();
        buttons = buttons.child(
            action_button(
                SharedString::from(format!("decisions-comment-delete:{id}")),
                Intent::Quiet,
                Some(IconName::Trash),
                "Delete",
            )
            .accessibility_label(format!("Delete the comment by {author}"))
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.ask_delete(Some(&deleted), cx);
            })),
        );
    }
    buttons.into_any_element()
}

fn thread_toggle(row: &Row<'_>, cx: &mut Context<Decisions>) -> Option<AnyElement> {
    let comment = row.comment;
    let thread = row.comments.threads.get(&comment.id);
    let loaded = thread.map_or(0, |thread| thread.items.len());
    let count = usize::try_from(comment.reply_count)
        .unwrap_or(usize::MAX)
        .max(loaded);
    if count == 0 {
        return None;
    }
    let open = thread.is_some_and(|thread| thread.open);
    let label = match (open, count) {
        (true, _) => "Hide replies".to_owned(),
        (false, 1) => "Show 1 reply".to_owned(),
        (false, count) => format!("Show {count} replies"),
    };
    let root = comment.id.clone();
    Some(
        action_button(
            SharedString::from(format!("decisions-comment-thread:{root}")),
            Intent::Quiet,
            Some(if open {
                IconName::ChevronDown
            } else {
                IconName::ChevronRight
            }),
            label,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.toggle_thread(&root, cx);
        }))
        .into_any_element(),
    )
}
