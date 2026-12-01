//! Section captions in the navigator.

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, Div, InteractiveElement as _, ParentElement as _, Role, SharedString, Stateful,
    StatefulInteractiveElement as _, Styled as _, div,
};

use super::super::{header, text_edge};
use crate::tokens::Tokens;

/// A section label above a run of navigator rows, such as "Views". It shows
/// in capitals; its accessible name and id keep the text as written.
// qual:api
pub fn nav_section(label: impl Into<SharedString>, cx: &App) -> Stateful<Div> {
    nav_section_at(label, super::super::navigator_position::top(cx), cx)
}

pub(super) fn nav_section_at(label: impl Into<SharedString>, top: bool, cx: &App) -> Stateful<Div> {
    let tokens = Tokens::current(cx);
    let label = label.into();
    div()
        .id(SharedString::from(format!("nav-section:{label}")))
        .role(Role::Heading)
        .aria_label(label.clone())
        .flex_shrink_0()
        .when(top, |section| section.pl_2().pr_1())
        .when(!top, |section| {
            section.w_full().px(text_edge(&tokens)).pt_3().pb_1()
        })
        .text_size(tokens.caption_size())
        .font_weight(gpui_kit::FontWeight::SEMIBOLD)
        .text_color(tokens.muted)
        .child(header::capitals(&label))
}
