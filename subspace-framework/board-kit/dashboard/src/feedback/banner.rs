//! The retained-data error banner, including a wrapping row for several
//! recovery controls.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{Div, IntoElement, ParentElement as _, Styled as _, div, px};

use super::{RETRY_MARGIN_PX, Words, text_key};
use crate::rich;
use crate::tokens::Tokens;

const BANNER_VERTICAL_PADDING_PX: f32 = 6.;

/// A compact load failure, its words' chat choice kept. Several recovery
/// controls move to a wrapping row under the words, so each stays reachable
/// in a narrow pane.
pub fn words(
    tokens: &Tokens,
    instance: &'static str,
    words: Words,
    actions: impl IntoIterator<Item = impl IntoElement>,
) -> Div {
    let title_key = text_key(instance, "banner", "title", &words.title);
    let message_key = text_key(instance, "banner", "message", &words.title);
    let title = div().text_color(tokens.red).child(rich::plain_text_with(
        title_key,
        &words.title,
        words.chat,
    ));
    let message = rich::plain_text_with(message_key, &words.message, words.chat)
        .flex_1()
        .min_w_0()
        .text_color(tokens.muted);
    let actions: Vec<_> = actions.into_iter().collect();
    if actions.len() > 1 {
        return v_flex()
            .w_full()
            .px(tokens.pad_x)
            .py(px(BANNER_VERTICAL_PADDING_PX))
            .border_b_1()
            .border_color(tokens.red)
            .text_size(tokens.row_font)
            .child(h_flex().w_full().gap_2().child(title).child(message))
            .child(
                h_flex()
                    .mt(px(RETRY_MARGIN_PX))
                    .w_full()
                    .flex_wrap()
                    .justify_end()
                    .gap_2()
                    .children(actions),
            );
    }
    h_flex()
        .w_full()
        .gap_2()
        .px(tokens.pad_x)
        .py(px(BANNER_VERTICAL_PADDING_PX))
        .border_b_1()
        .border_color(tokens.red)
        .text_size(tokens.row_font)
        .child(title)
        .child(message)
        .children(actions)
}
