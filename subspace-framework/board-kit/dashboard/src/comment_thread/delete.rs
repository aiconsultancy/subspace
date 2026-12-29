//! The question under a comment before it is deleted: its replies stay, and a
//! deleted comment cannot come back.

use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, ClickEvent, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, TestSupportExt as _, Window, div,
};
use subspace_lucide::IconName;

use crate::Tokens;
use crate::action::{Intent, action_button};

const ASK: &str = "Delete this comment? Its replies stay. A deleted comment cannot be restored.";

/// Asks whether to delete the comment `id`. Element IDs start with `scope`, as
/// a [`CommentRow`](super::CommentRow)'s do: `scope-comment-delete-ask:<id>`,
/// and `-notice`, `-cancel` and `-confirm` in place of `-ask`.
pub struct DeleteQuestion {
    pub scope: SharedString,
    pub id: SharedString,
    /// Why the last try was refused.
    pub notice: Option<SharedString>,
    pub deleting: bool,
}

impl DeleteQuestion {
    pub fn render(
        self,
        keep: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
        delete: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
        tokens: &Tokens,
    ) -> AnyElement {
        let id = |part: &str| {
            SharedString::from(format!("{}-comment-delete-{part}:{}", self.scope, self.id))
        };
        let notice = self.notice.map(|words| {
            div()
                .id(id("notice"))
                .test_support()
                .w_full()
                .min_w_0()
                .text_color(tokens.red)
                .child(words)
        });
        let keep = action_button(
            id("cancel"),
            Intent::Quiet,
            Some(IconName::Undo2),
            "Keep comment",
        )
        .on_click(keep);
        let label = if self.deleting {
            "Deleting…"
        } else {
            "Delete comment"
        };
        let delete = action_button(id("confirm"), Intent::Reject, Some(IconName::Trash), label)
            .disabled(self.deleting)
            .on_click(delete);
        v_flex()
            .id(id("ask"))
            .test_support()
            .w_full()
            .min_w_0()
            .gap_2()
            .child(div().w_full().min_w_0().child(ASK))
            .children(notice)
            .child(h_flex().flex_wrap().gap_2().child(keep).child(delete))
            .into_any_element()
    }
}
