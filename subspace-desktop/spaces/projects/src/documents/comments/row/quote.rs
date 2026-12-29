//! The passage above a thread or a new comment.
use super::{CommentsPane, Quote};
use gpui_kit::component::{Disableable as _, v_flex};
use gpui_kit::{
    AnyElement, Context, Div, InteractiveElement as _, IntoElement as _, ParentElement as _,
    Styled as _, TestSupportExt as _, div,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
};
use subspace_framework::lucide::IconName;
const QUOTE_LINES: usize = 4;
/// The words of a passage, and the revision they come from once they are gone
/// from the text.
pub(super) fn quote_box(quote: &Quote, tokens: &Tokens) -> Div {
    let gone = quote.range.is_none().then(|| {
        div().text_sm().child(format!(
            "From revision {}. This passage is no longer in the text.",
            quote.revision
        ))
    });
    v_flex()
        .w_full()
        .min_w_0()
        .gap_1()
        .text_color(tokens.muted)
        .child(
            div()
                .w_full()
                .min_w_0()
                .whitespace_normal()
                .line_clamp(QUOTE_LINES)
                .child(format!("“{}”", quote.words)),
        )
        .children(gone)
}

/// The passage that the new comment is about, with **Remove quote**.
pub(in crate::documents::comments) fn new_quote(
    pane: &CommentsPane,
    tokens: &Tokens,
    cx: &mut Context<CommentsPane>,
) -> Option<AnyElement> {
    let discussion = pane.discussion.read(cx);
    let sending = discussion.sending.is_some();
    let quote = pane.placement.new.as_ref()?;
    Some(
        v_flex()
            .id("document-comment-new-quote")
            .test_support()
            .items_start()
            .w_full()
            .min_w_0()
            .gap_2()
            .child(quote_box(quote, tokens))
            .child(
                action_button(
                    "document-comment-remove-quote",
                    Intent::Quiet,
                    Some(IconName::X),
                    "Remove quote",
                )
                .disabled(sending)
                .on_click(cx.listener(|this, _, window, cx| this.comment_on(None, window, cx))),
            )
            .into_any_element(),
    )
}
