use gpui_kit::component::h_flex;
use gpui_kit::{
    AnyElement, Div, InteractiveElement as _, ParentElement as _, Stateful, Styled as _,
};

use super::super::text_edge;
use crate::tokens::Tokens;

pub(super) fn foot(footer: AnyElement, tokens: &Tokens) -> Stateful<Div> {
    h_flex()
        .id("workspace-navigator-footer")
        .w_full()
        .min_w_0()
        .flex_shrink_0()
        .gap_2()
        .px(text_edge(tokens))
        .py_2()
        .border_t_1()
        .border_color(tokens.sidebar_line)
        .text_size(tokens.secondary_size())
        .text_color(tokens.muted)
        .child(footer)
}
