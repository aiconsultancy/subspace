//! The decision number and its native Copy menu.

use gpui_kit::{
    InteractiveElement as _, IntoElement, ParentElement as _, StatefulInteractiveElement as _,
    Styled as _, TestSupportExt as _, div,
};
use subspace_framework::dashboard::anchored::AnchoredContextMenuExt as _;
use subspace_framework::dashboard::row_menu::{self, GroupedMenu, MenuCommand, MenuGroup};
use subspace_framework::dashboard::{Tokens, rich};
use subspace_framework::lucide::IconName;

pub(super) fn copyable(value: &str, tokens: &Tokens) -> impl IntoElement {
    let value = value.to_owned();
    div()
        .id("decisions-page-reference")
        .test_support()
        .aria_label(value.clone())
        .text_color(tokens.muted)
        .child(rich::plain_text("decisions-page-reference-text", &value).menu(false))
        .anchored_context_menu(move |menu, window, cx| {
            let value = value.clone();
            let copy = MenuCommand::new(
                MenuGroup::Copy,
                "Copy decision number",
                IconName::Copy,
                move |_, cx| subspace_framework::dashboard::links::copy(value.clone(), cx),
            );
            row_menu::build(menu, GroupedMenu::new().with(copy), window, cx)
        })
}
