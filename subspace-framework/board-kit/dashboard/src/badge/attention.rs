//! A navigator row's waiting work: how many items wait, and whether one of
//! them asks for the person, as a mention or an assignment does.

use gpui_kit::component::h_flex;
use gpui_kit::{Div, FontWeight, ParentElement as _, SharedString, Styled as _, div};

use crate::Tokens;

/// The largest count an attention mark spells out; more reads `99+`.
pub const ATTENTION_LIMIT: usize = 99;

/// A count as a short mark: the number, or `99+` past [`ATTENTION_LIMIT`].
/// A Space's switcher badge and its navigator row use the same words.
pub fn count_label(count: usize) -> SharedString {
    if count > ATTENTION_LIMIT {
        format!("{ATTENTION_LIMIT}+").into()
    } else {
        count.to_string().into()
    }
}

/// `count` in the accent at caption size, led by a bold red `@` while
/// `mention` holds: something waits that names the person. Put it in a
/// navigator row's trailing slot while the count is above zero.
pub fn attention(count: usize, mention: bool, tokens: &Tokens) -> Div {
    h_flex()
        .flex_shrink_0()
        .gap_1()
        .text_size(tokens.caption_size())
        .text_color(tokens.accent)
        .children(mention.then(|| {
            div()
                .font_weight(FontWeight::BOLD)
                .text_color(tokens.red)
                .child("@")
        }))
        .child(count_label(count))
}

#[cfg(test)]
mod tests {
    use super::{ATTENTION_LIMIT, count_label};

    #[test]
    fn counts_past_the_limit_read_as_the_limit_and_more() {
        assert_eq!(count_label(0), "0");
        assert_eq!(count_label(ATTENTION_LIMIT), "99");
        assert_eq!(count_label(ATTENTION_LIMIT + 1), "99+");
    }
}
