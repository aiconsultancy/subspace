//! The inline delete confirmation under a comment: replies stay, and a
//! deleted comment cannot come back.

use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, ClickEvent, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, TestSupportExt as _, div,
};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::lucide::IconName;

use super::Slot;
use super::row::Row;
use crate::Decisions;

const ASK: &str = "Delete this comment? Its replies stay. A deleted comment cannot be restored.";

/// The confirmation, while the person is deciding whether to delete the
/// row's comment.
pub(super) fn confirm(
    row: &Row<'_>,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> Option<AnyElement> {
    let id = row.comment.id.as_str();
    if row.comments.deleting.as_deref() != Some(id) {
        return None;
    }
    let slot = Slot::Delete(id.to_owned());
    let notice = row.comments.notice_for(&slot).map(|words| {
        div()
            .id(SharedString::from(format!(
                "decisions-comment-delete-notice:{id}"
            )))
            .test_support()
            .w_full()
            .min_w_0()
            .text_color(tokens.red)
            .child(words.to_owned())
    });
    let sending = row.comments.sending.as_ref() == Some(&slot);
    Some(
        v_flex()
            .id(SharedString::from(format!(
                "decisions-comment-delete-ask:{id}"
            )))
            .test_support()
            .w_full()
            .min_w_0()
            .gap_2()
            .p_3()
            .border_1()
            .border_color(tokens.line)
            .rounded(tokens.surface_radius)
            .child(div().w_full().min_w_0().child(ASK))
            .children(notice)
            .child(buttons(id, sending, cx))
            .into_any_element(),
    )
}

/// Keep comment, then Delete comment.
fn buttons(id: &str, sending: bool, cx: &mut Context<Decisions>) -> AnyElement {
    let confirmed = id.to_owned();
    h_flex()
        .flex_wrap()
        .gap_2()
        .child(
            action_button(
                SharedString::from(format!("decisions-comment-delete-cancel:{id}")),
                Intent::Neutral,
                None,
                "Keep comment",
            )
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.ask_delete(None, cx))),
        )
        .child(
            action_button(
                SharedString::from(format!("decisions-comment-delete-confirm:{id}")),
                Intent::Reject,
                Some(IconName::Trash),
                if sending {
                    "Deleting…"
                } else {
                    "Delete comment"
                },
            )
            .disabled(sending)
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.confirm_delete(&confirmed, window, cx);
            })),
        )
        .into_any_element()
}
